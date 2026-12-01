import { createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, lt, ne, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
	activateRequest,
	heartbeatRequest,
	moveRequest,
	type ActivateAnswer,
	type HeartbeatRequest
} from '../activation';
import { decrypt, encrypt, randomToken, ringDigests, sha256 } from '../auth/crypto';
import { AppError } from '../errors';
import { INSTANCE_REQUEST_PREFIX, instanceIdOf } from '../instance';
import { signLease } from '../licence';
import { log } from '../log';
import { localHit } from '../ratelimit';
import { record } from './audit';
import { portalConfig } from './config';
import { portalPool } from './db';
import { dbClockSkew, MAX_CLOCK_SKEW_MS } from './licences';
import { activations, activationTokens, heartbeats, LINEAGES, licences, licenceVersions } from './schema';
import { leaseSigners } from './signing';
import type { PortalTx, Staff } from './staff';

export const CODE_DAYS = 7;
export const ACTIVATE_PER_IP_MIN = 10;
export const HEARTBEAT_PER_IP_MIN = 600;
const KEEP_ANSWERS_DAYS = 7;
export const CLONE_DAYS = 7;
export const PROMOTE_AFTER_MS = 48 * 3_600_000;
export const DIVERGE_EVERY_DAYS = 30;
export const REBIND_GRACE_DAYS = 14;
export const RESTORE_DAYS = 30;
const RESTORE_SEQ_JUMP = 100_000;
const SENT_AT_SKEW_MS = 10 * 60_000;
const DAY = 86_400_000;

const db = () => portalPool().db;
const sealed = (id: string, token: string) => encrypt(token, portalConfig().ring, `activation:${id}`);
const opened = (id: string, blob: string) => decrypt(blob, portalConfig().ring, `activation:${id}`);
const refused = (code: string, message: string, status = 409) => new AppError(code, message, status);
const badCode = () => refused('activation_code', 'That activation code is not valid or has expired.', 404);

async function nextSeq(tx: PortalTx, licenceId: string, held = 0) {
	const [{ last }] = await tx
		.select({ last: sql<number>`coalesce(max(${activations.seq}), 0)::int` })
		.from(activations)
		.where(eq(activations.licenceId, licenceId));
	return Math.max(last, Math.min(held, last + RESTORE_SEQ_JUMP)) + 1;
}

type Lineage = (typeof LINEAGES)[number];
const TOKEN_PURPOSE = 'activation-token';
const tokenMacs = (activationId: string, head: Buffer) =>
	ringDigests(TOKEN_PURPOSE, Buffer.concat([Buffer.from(activationId), head]), portalConfig().ring);

function mintToken(activationId: string, lineage: Lineage) {
	const at = new Date();
	const head = Buffer.alloc(16);
	head.writeUIntBE(at.getTime(), 0, 6);
	head[6] = LINEAGES.indexOf(lineage);
	randomBytes(9).copy(head, 7);
	const token = Buffer.concat([head, tokenMacs(activationId, head)[0].subarray(0, 16)]).toString('base64url');
	return { token, row: { hash: sha256(token), activationId, lineage, createdAt: at } };
}

function readToken(activationId: string, token: string): { issuedAt: number; lineage: Lineage } | null {
	const raw = Buffer.from(token, 'base64url');
	if (raw.length !== 32) return null;
	const head = raw.subarray(0, 16);
	const mac = raw.subarray(16);
	if (!tokenMacs(activationId, head).some((d) => timingSafeEqual(d.subarray(0, 16), mac))) return null;
	const lineage = LINEAGES[head[6]];
	return lineage ? { issuedAt: head.readUIntBE(0, 6), lineage } : null;
}

async function restoredToken(tx: PortalTx, req: HeartbeatRequest, tokenHash: string) {
	const held = await tx
		.select()
		.from(activations)
		.where(
			and(
				eq(activations.licenceId, req.licence_id),
				eq(activations.instanceId, req.instance_id),
				isNotNull(activations.activatedAt)
			)
		)
		.for('update');
	const now = Date.now();
	for (const a of held) {
		const t = readToken(a.id, req.token);
		if (!t) continue;
		if (t.issuedAt > now + SENT_AT_SKEW_MS || now - t.issuedAt > RESTORE_DAYS * DAY) return null;
		if (t.lineage === 'clone' && !a.cloneUntil) return null;
		const epochMs = (where: SQL | undefined) =>
			sql<
				number | null
			>`(extract(epoch from max(${activationTokens.createdAt}) filter (where ${where ?? sql`true`})) * 1000)::float8`;
		const [{ newest, before }] = await tx
			.select({
				newest: epochMs(undefined),
				before: epochMs(a.restoredAt ? lt(activationTokens.createdAt, a.restoredAt) : undefined)
			})
			.from(activationTokens)
			.where(eq(activationTokens.activationId, a.id));
		const newer = (than: number | null) => than === null || t.issuedAt > than;
		const raced = !!a.restoredAt && t.issuedAt < a.restoredAt.getTime() && newer(before);
		if (!newer(newest) && !raced) return null;
		await tx
			.update(activationTokens)
			.set({ used: true })
			.where(and(eq(activationTokens.activationId, a.id), eq(activationTokens.lineage, t.lineage)));
		const [token] = await tx
			.insert(activationTokens)
			.values({ hash: tokenHash, activationId: a.id, lineage: t.lineage, createdAt: new Date(t.issuedAt) })
			.returning();
		await tx
			.update(activations)
			.set({ restoredAt: new Date(now) })
			.where(eq(activations.id, a.id));
		await record(tx, null, 'licence.token_restored', a.licenceId, { activation: a.id, lineage: t.lineage, raced });
		return { token, a, restored: true };
	}
	return null;
}

async function latestSigned(tx: PortalTx, licenceId: string) {
	const [v] = await tx
		.select({ version: licenceVersions.version, payload: licenceVersions.payload, document: licenceVersions.document })
		.from(licenceVersions)
		.where(and(eq(licenceVersions.licenceId, licenceId), eq(licenceVersions.status, 'signed')))
		.orderBy(desc(licenceVersions.version))
		.limit(1);
	return v;
}

export async function createActivationCode(licenceId: string, actor: Staff) {
	if (!actor.roles.includes('issuer'))
		throw new AppError('forbidden', 'Only issuers can create activation codes.', 403);
	if (!z.uuid().safeParse(licenceId).success) throw new AppError('licence_not_found', 'Licence not found.', 404);
	return db().transaction(async (tx) => {
		const [l] = await tx
			.select({ revokedAt: licences.revokedAt })
			.from(licences)
			.where(eq(licences.id, licenceId))
			.for('update');
		if (!l) throw new AppError('licence_not_found', 'Licence not found.', 404);
		if (l.revokedAt) throw refused('licence_revoked', 'This licence is revoked.');
		return newActivationCode(tx, licenceId, actor.id);
	});
}

export async function newActivationCode(tx: PortalTx, licenceId: string, actorId: string | null) {
	const v = await latestSigned(tx, licenceId);
	if (v?.payload.mode !== 'online') throw refused('not_online', 'Only a signed online licence can be activated.');
	const id = randomUUID();
	const code = `HRMSC1.${randomToken(18)}`;
	await tx.insert(activations).values({
		id,
		licenceId,
		codeHash: sha256(code),
		createdBy: actorId,
		expiresAt: new Date(Date.now() + CODE_DAYS * DAY)
	});
	await record(tx, actorId, 'licence.activation_code', licenceId, { activation: id });
	return code;
}

export const listActivations = (licenceId: string) =>
	z.uuid().safeParse(licenceId).success
		? db()
				.select({
					id: activations.id,
					createdAt: activations.createdAt,
					expiresAt: activations.expiresAt,
					instanceId: activations.instanceId,
					appUrl: activations.appUrl,
					appVersion: activations.appVersion,
					seq: activations.seq,
					activatedAt: activations.activatedAt,
					revokedAt: activations.revokedAt,
					lastSeenAt: activations.lastSeenAt,
					lastSeats: activations.lastSeats,
					cloneUntil: activations.cloneUntil,
					pendingUrl: activations.pendingUrl,
					rebindSince: activations.rebindSince,
					restoreConfirmedAt: activations.restoreConfirmedAt
				})
				.from(activations)
				.where(eq(activations.licenceId, licenceId))
				.orderBy(desc(activations.createdAt))
				.limit(100)
		: Promise.resolve([]);

export function readRequest<S extends typeof activateRequest | typeof heartbeatRequest | typeof moveRequest>(
	raw: string,
	signature: string | null,
	schema: S
): z.infer<S> {
	const bad = () => refused('bad_request', 'That is not a licence portal request.', 400);
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		throw bad();
	}
	const parsed = schema.safeParse(json);
	if (!parsed.success) throw bad();
	const req = parsed.data as z.infer<S>;
	if (instanceIdOf(req.public_key) !== req.instance_id) throw bad();
	let signed = false;
	try {
		const key = createPublicKey({ key: Buffer.from(req.public_key, 'base64url'), format: 'der', type: 'spki' });
		signed =
			key.asymmetricKeyType === 'ed25519' &&
			/^[A-Za-z0-9_-]{86}$/.test(signature ?? '') &&
			verify(null, Buffer.from(`${INSTANCE_REQUEST_PREFIX}.${raw}`), key, Buffer.from(signature!, 'base64url'));
	} catch {
		signed = false;
	}
	if (!signed) throw refused('bad_signature', 'The request is not signed by this installation.', 401);
	if (Math.abs(Date.now() - Date.parse(req.sent_at)) > SENT_AT_SKEW_MS)
		throw refused('clock', 'The server clock is more than 10 minutes off. Fix the server time (NTP).', 400);
	return req;
}

const PER_IP_MIN = { activate: ACTIVATE_PER_IP_MIN, heartbeat: HEARTBEAT_PER_IP_MIN, move: ACTIVATE_PER_IP_MIN };

export function limitInstanceCalls(bucket: keyof typeof PER_IP_MIN, ip: string) {
	const hit = localHit(`portal-${bucket}`, ip, PER_IP_MIN[bucket], 60_000);
	if (!hit.ok) throw new AppError('limited', `Too many attempts. Try again in ${hit.retryAfter} seconds.`, 429);
}

function signers() {
	try {
		return leaseSigners();
	} catch (err) {
		log.error({ err }, 'portal cannot sign leases');
		throw refused('no_signing_key', 'The licence portal cannot activate licences right now. Try again later.', 503);
	}
}

export async function activate(raw: string, signature: string | null): Promise<ActivateAnswer> {
	const req = readRequest(raw, signature, activateRequest);
	const leaseKeys = signers();
	return db().transaction(async (tx) => {
		const [a] = await tx
			.select()
			.from(activations)
			.where(eq(activations.codeHash, sha256(req.code)))
			.for('update');
		if (!a || a.revokedAt || (!a.activatedAt && a.expiresAt.getTime() < Date.now())) throw badCode();
		const [l] = await tx.select({ revokedAt: licences.revokedAt }).from(licences).where(eq(licences.id, a.licenceId));
		if (l.revokedAt) throw refused('licence_revoked', 'This licence is revoked.');
		if (a.activatedAt) {
			const used = () => refused('activation_used', 'This activation code was already used.');
			if (a.instanceId !== req.instance_id || !a.lease || !a.tokenSealed) throw used();
			const token = opened(a.id, a.tokenSealed);
			const [first] = await tx
				.select({ used: activationTokens.used })
				.from(activationTokens)
				.where(eq(activationTokens.hash, sha256(token)));
			if (!first || first.used) throw used();
			return { lease: a.lease, token };
		}
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext('portal-lease'), hashtext(${a.licenceId}))`);
		const skew = await dbClockSkew(tx);
		if (skew > MAX_CLOCK_SKEW_MS) throw refused('clock_skew', 'The licence portal clock is off. Try again later.', 503);
		const v = await latestSigned(tx, a.licenceId);
		if (!v?.document || v.payload.mode !== 'online')
			throw refused('not_online', 'This licence is not an online licence.');
		if (v.payload.instance_id !== req.instance_id)
			throw refused('other_install', 'This activation code is for another installation.');
		const seq = await nextSeq(tx, a.licenceId);
		const now = new Date();
		const lease = signLease(
			{
				v: 1,
				licence_id: a.licenceId,
				licence_version: v.version,
				instance_id: req.instance_id,
				seq,
				issued_at: now.toISOString(),
				expires_at: new Date(now.getTime() + v.payload.lease_days * DAY).toISOString(),
				status: 'active',
				revoked_kids: portalConfig().PORTAL_REVOKED_KIDS,
				latest: v.document
			},
			leaseKeys
		);
		const { token, row } = mintToken(a.id, 'primary');
		await tx.insert(activationTokens).values(row);
		await tx
			.update(activations)
			.set({ revokedAt: now })
			.where(
				and(
					eq(activations.licenceId, a.licenceId),
					ne(activations.id, a.id),
					isNotNull(activations.activatedAt),
					isNull(activations.revokedAt)
				)
			);
		await tx
			.update(activations)
			.set({
				instanceId: req.instance_id,
				appUrl: req.app_url,
				appVersion: req.app_version,
				seq,
				lease,
				tokenSealed: sealed(a.id, token),
				activatedAt: now,
				lastSeenAt: now
			})
			.where(eq(activations.id, a.id));
		await record(tx, null, 'licence.activate', a.licenceId, {
			activation: a.id,
			seq,
			version: v.version,
			instance: req.instance_id,
			app_url: req.app_url
		});
		return { lease, token };
	});
}

const unknownToken = () =>
	refused('unknown_token', 'This server is not activated for that licence. Activate it again.', 401);

const usedRequest = () => refused('bad_request', 'That request id was already used.', 400);

export async function heartbeat(raw: string, signature: string | null): Promise<ActivateAnswer> {
	const req = readRequest(raw, signature, heartbeatRequest);
	const leaseKeys = signers();
	const tokenHash = sha256(req.token);
	return db().transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext('portal-lease'), hashtext(${req.licence_id}))`);
		const [known] = await tx
			.select({ token: activationTokens, a: activations })
			.from(activationTokens)
			.innerJoin(activations, eq(activations.id, activationTokens.activationId))
			.where(eq(activationTokens.hash, tokenHash))
			.for('update', { of: activations });
		const row = known ?? (await restoredToken(tx, req, tokenHash));
		if (!row || row.a.licenceId !== req.licence_id || row.a.instanceId !== req.instance_id) throw unknownToken();
		const { token, a } = row;
		const [done] = await tx.select().from(heartbeats).where(eq(heartbeats.requestId, req.request_id));
		if (done) {
			if (done.tokenHash !== tokenHash || done.activationId !== a.id) throw usedRequest();
			return { lease: done.lease, token: opened(a.id, done.tokenSealed) };
		}
		const skew = await dbClockSkew(tx);
		if (skew > MAX_CLOCK_SKEW_MS) throw refused('clock_skew', 'The licence portal clock is off. Try again later.', 503);
		const [l] = await tx.select({ revokedAt: licences.revokedAt }).from(licences).where(eq(licences.id, a.licenceId));
		const v = await latestSigned(tx, a.licenceId);
		const now = new Date();
		const live = !l.revokedAt && !a.revokedAt && v?.payload.mode === 'online' && v.payload.instance_id === a.instanceId;
		const leaseDays = (v?.payload.lease_days ?? 1) * DAY;
		type Plan = {
			status: 'active' | 'revoked' | 'clone_suspected' | 'rebind_required';
			lineage: Lineage;
			from: Date;
			to: Date;
			graceUntil?: Date;
		};
		let plan: Plan;
		const fresh = { from: now, to: new Date(now.getTime() + leaseDays) };
		const set: Partial<typeof activations.$inferInsert> = {};
		const primary = async (): Promise<Plan> => {
			const moved = req.app_url !== a.appUrl;
			const since = moved ? (a.rebindSince ?? now) : null;
			Object.assign(set, {
				lastSeenAt: now,
				lastSeats: req.seats,
				appVersion: req.app_version,
				rebindSince: since,
				pendingUrl: moved ? req.app_url : null
			});
			if (moved && !a.rebindSince)
				await record(tx, null, 'licence.address_changed', a.licenceId, {
					activation: a.id,
					from: a.appUrl,
					to: req.app_url
				});
			return since
				? {
						status: 'rebind_required',
						lineage: 'primary',
						...fresh,
						graceUntil: new Date(since.getTime() + REBIND_GRACE_DAYS * DAY)
					}
				: { status: 'active', lineage: 'primary', ...fresh };
		};
		if (!live) plan = { status: 'revoked', lineage: token.lineage, ...fresh };
		else if (token.lineage === 'primary' && !token.used) plan = await primary();
		else if (token.lineage === 'clone') {
			const primarySilent = !a.lastSeenAt || now.getTime() - a.lastSeenAt.getTime() > PROMOTE_AFTER_MS;
			if (!a.cloneUntil || !a.divergedAt) throw unknownToken();
			if (primarySilent || a.restoreConfirmedAt) {
				await tx
					.update(activationTokens)
					.set({ used: true })
					.where(and(eq(activationTokens.activationId, a.id), eq(activationTokens.lineage, 'primary')));
				Object.assign(set, { cloneUntil: null, restoreConfirmedAt: null });
				plan = await primary();
				await record(tx, null, 'licence.clone_promoted', a.licenceId, {
					activation: a.id,
					confirmed: !!a.restoreConfirmedAt
				});
			} else plan = { status: 'clone_suspected', lineage: 'clone', from: a.divergedAt, to: a.cloneUntil };
		} else {
			if (a.divergedAt && now.getTime() - a.divergedAt.getTime() < DIVERGE_EVERY_DAYS * DAY)
				throw refused(
					'clone_limit',
					'Another copy of this server already used this licence this month. Ask your vendor.',
					409
				);
			const cloneUntil = new Date(now.getTime() + CLONE_DAYS * DAY);
			plan = { status: 'clone_suspected', lineage: 'clone', from: now, to: cloneUntil };
			Object.assign(set, { divergedAt: now, cloneUntil });
			await record(tx, null, 'licence.clone_suspected', a.licenceId, {
				activation: a.id,
				app_url: req.app_url,
				seats: req.seats
			});
		}
		const seq = await nextSeq(tx, a.licenceId, 'restored' in row ? (req.seq ?? 0) : 0);
		const lease = signLease(
			{
				v: 1,
				licence_id: a.licenceId,
				licence_version: v?.version ?? 1,
				instance_id: req.instance_id,
				seq,
				issued_at: plan.from.toISOString(),
				expires_at: plan.to.toISOString(),
				status: plan.status,
				...(plan.graceUntil ? { grace_until: plan.graceUntil.toISOString() } : {}),
				revoked_kids: portalConfig().PORTAL_REVOKED_KIDS,
				...(live && v?.document ? { latest: v.document } : {})
			},
			leaseKeys
		);
		const { token: next, row: nextRow } = mintToken(a.id, plan.lineage);
		await tx.update(activationTokens).set({ used: true }).where(eq(activationTokens.hash, tokenHash));
		await tx.insert(activationTokens).values(nextRow);
		await tx
			.update(activations)
			.set({ ...set, seq })
			.where(eq(activations.id, a.id));
		const [kept] = await tx
			.insert(heartbeats)
			.values({
				requestId: req.request_id,
				activationId: a.id,
				tokenHash,
				nextHash: sha256(next),
				lease,
				tokenSealed: sealed(a.id, next)
			})
			.onConflictDoNothing()
			.returning({ requestId: heartbeats.requestId });
		if (!kept) throw usedRequest();
		await tx
			.delete(heartbeats)
			.where(
				and(
					eq(heartbeats.activationId, a.id),
					lt(heartbeats.createdAt, new Date(now.getTime() - KEEP_ANSWERS_DAYS * DAY)),
					sql`exists (select 1 from ${activationTokens} t where t.hash = ${heartbeats.nextHash} and t.used)`
				)
			);
		return { lease, token: next };
	});
}
