import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { activateRequest, type ActivateAnswer } from '../activation';
import { decrypt, encrypt, randomToken, sha256 } from '../auth/crypto';
import { AppError } from '../errors';
import { INSTANCE_REQUEST_PREFIX, instanceIdOf } from '../instance';
import { signLease } from '../licence';
import { log } from '../log';
import { localHit } from '../ratelimit';
import { record } from './audit';
import { portalConfig } from './config';
import { portalPool } from './db';
import { dbClockSkew, MAX_CLOCK_SKEW_MS } from './licences';
import { activations, licences, licenceVersions } from './schema';
import { leaseSigners } from './signing';
import type { PortalTx, Staff } from './staff';

export const CODE_DAYS = 7;
export const ACTIVATE_PER_IP_MIN = 10;
const SENT_AT_SKEW_MS = 10 * 60_000;
const DAY = 86_400_000;

const db = () => portalPool().db;
const sealed = (id: string, token: string) => encrypt(token, portalConfig().ring, `activation:${id}`);
const opened = (id: string, blob: string) => decrypt(blob, portalConfig().ring, `activation:${id}`);
const refused = (code: string, message: string, status = 409) => new AppError(code, message, status);
const badCode = () => refused('activation_code', 'That activation code is not valid or has expired.', 404);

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
		const v = await latestSigned(tx, licenceId);
		if (v?.payload.mode !== 'online') throw refused('not_online', 'Only a signed online licence can be activated.');
		const id = randomUUID();
		const code = `HRMSC1.${randomToken(18)}`;
		await tx.insert(activations).values({
			id,
			licenceId,
			codeHash: sha256(code),
			createdBy: actor.id,
			expiresAt: new Date(Date.now() + CODE_DAYS * DAY)
		});
		await record(tx, actor.id, 'licence.activation_code', licenceId, { activation: id });
		return code;
	});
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
					revokedAt: activations.revokedAt
				})
				.from(activations)
				.where(eq(activations.licenceId, licenceId))
				.orderBy(desc(activations.createdAt))
				.limit(100)
		: Promise.resolve([]);

function readRequest(raw: string, signature: string | null) {
	const bad = () => refused('bad_request', 'That is not an activation request.', 400);
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		throw bad();
	}
	const parsed = activateRequest.safeParse(json);
	if (!parsed.success) throw bad();
	const req = parsed.data;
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
	if (!signed) throw refused('bad_signature', 'The activation request is not signed by this installation.', 401);
	if (Math.abs(Date.now() - Date.parse(req.sent_at)) > SENT_AT_SKEW_MS)
		throw refused('clock', 'The server clock is more than 10 minutes off. Fix the server time (NTP).', 400);
	return req;
}

export function limitActivation(ip: string) {
	const hit = localHit('portal-activate', ip, ACTIVATE_PER_IP_MIN, 60_000);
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
	const req = readRequest(raw, signature);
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
			if (a.instanceId !== req.instance_id || !a.lease || !a.tokenSealed)
				throw refused('activation_used', 'This activation code was already used.');
			return { lease: a.lease, token: opened(a.id, a.tokenSealed) };
		}
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext('portal-lease'), hashtext(${a.licenceId}))`);
		const skew = await dbClockSkew(tx);
		if (skew > MAX_CLOCK_SKEW_MS) throw refused('clock_skew', 'The licence portal clock is off. Try again later.', 503);
		const v = await latestSigned(tx, a.licenceId);
		if (!v?.document || v.payload.mode !== 'online')
			throw refused('not_online', 'This licence is not an online licence.');
		if (v.payload.instance_id !== req.instance_id)
			throw refused('other_install', 'This activation code is for another installation.');
		const [{ last }] = await tx
			.select({ last: sql<number>`coalesce(max(${activations.seq}), 0)::int` })
			.from(activations)
			.where(eq(activations.licenceId, a.licenceId));
		const now = new Date();
		const seq = last + 1;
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
				revoked_kids: [],
				latest: v.document
			},
			leaseKeys
		);
		const token = randomToken();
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
				activatedAt: now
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
