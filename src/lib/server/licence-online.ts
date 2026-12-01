import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RELEASED_ON } from '../version';
import {
	ACTIVATE_PATH,
	activateAnswer,
	ACTIVATION_CODE,
	HEARTBEAT_PATH,
	MOVE_PATH,
	moveAnswer,
	SIGNATURE_HEADER,
	type ActivateAnswer
} from './activation';
import { decrypt, encrypt } from './auth/crypto';
import { config } from './config';
import { authPool } from './db';
import { licenceLeases, licenceRevokedKids, platformAudit } from './db/schema';
import { AppError } from './errors';
import { instanceSigner } from './instance';
import {
	bustLicences,
	CLOCK_TOLERANCE,
	installLicence,
	invalid,
	readLease,
	readLicence,
	signingKids,
	syncRevokedKids,
	verifiedKey,
	type Licence
} from './licence';
import { testKeysLoaded } from './licence-test-hook';
import { log } from './log';
import { SAFE_FETCH_TIMEOUT_MS, safeFetch, type SafeResponse } from './safe-fetch';

type Post = { method: 'POST'; headers: Record<string, string>; body: string };

const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//;

const send = (url: string, init: Post): Promise<SafeResponse> =>
	testKeysLoaded() && LOCAL.test(url)
		? fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(SAFE_FETCH_TIMEOUT_MS) }).then(
				async (r) => ({ status: r.status, body: await r.text() })
			)
		: safeFetch(url, init);

export const STALE_AFTER_MS = 2 * 86_400_000;
const HEARTBEAT_BATCH = 10;

const unreachable = () =>
	new AppError(
		'portal_unreachable',
		'The licence portal could not be reached. Check LICENCE_PORTAL_URL and the network, then try again.',
		502
	);

export async function activateLicence(
	rawCode: string,
	actorUserId: string | null,
	opts: { scope?: Licence['scope'] } = {}
) {
	const code = rawCode.trim();
	if (!ACTIVATION_CODE.test(code)) throw invalid('Enter the activation code from your vendor.');
	const portal = config().LICENCE_PORTAL_URL;
	if (!portal)
		throw new AppError('no_portal', 'Online activation needs LICENCE_PORTAL_URL. Ask your administrator.', 503);
	return storeLease(await callPortal(portal, ACTIVATE_PATH, { code }, activateAnswer), actorUserId, opts);
}

export async function requestLicenceMove(licenceId: string) {
	const id = licenceId.trim();
	if (!z.uuid().safeParse(id).success) throw invalid('Enter the licence id from your licence or your vendor.');
	const portal = config().LICENCE_PORTAL_URL;
	if (!portal)
		throw new AppError('no_portal', 'Moving a licence needs LICENCE_PORTAL_URL. Ask your administrator.', 503);
	return (await callPortal(portal, MOVE_PATH, { licence_id: id }, moveAnswer)).sent_to;
}

async function callPortal<T extends z.ZodType>(
	portal: string,
	path: string,
	fields: Record<string, unknown>,
	schema: T
): Promise<z.infer<T>> {
	const me = await instanceSigner();
	const body = JSON.stringify({
		...fields,
		instance_id: me.instanceId,
		public_key: me.publicKey,
		app_url: config().APP_URL,
		app_version: RELEASED_ON,
		sent_at: new Date().toISOString()
	});
	const res = await send(new URL(path, portal).href, {
		method: 'POST',
		headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: me.sign(body) },
		body
	}).catch(() => Promise.reject(unreachable()));
	let json: unknown = null;
	try {
		json = JSON.parse(res.body);
	} catch {
		json = null;
	}
	if (res.status !== 200) {
		const said = (json as { message?: unknown } | null)?.message;
		throw new AppError(
			'activation_refused',
			typeof said === 'string' && said ? said.slice(0, 300) : `The licence portal refused the request (${res.status}).`,
			400
		);
	}
	const answer = schema.safeParse(json);
	if (!answer.success) throw invalid('The licence portal sent an answer this version cannot read.');
	return answer.data;
}

export async function storeLease(
	answer: ActivateAnswer,
	actorUserId: string | null,
	opts: { scope?: Licence['scope'] } = {}
) {
	const document = answer.lease.trim();
	const lease = readLease(document);
	const { instanceId } = await verifiedKey();
	if (lease.instance_id !== instanceId) throw invalid('This activation is for another installation.');
	if (lease.status !== 'active' || !lease.latest) throw invalid('The licence portal did not activate this licence.');
	if (Date.parse(lease.issued_at) > Date.now() + CLOCK_TOLERANCE)
		throw invalid('This lease is issued in the future. Check the server clock (NTP).');
	const latest = readLicence(lease.latest);
	if (latest.id !== lease.licence_id || latest.version !== lease.licence_version || latest.mode !== 'online')
		throw invalid('The licence portal sent a licence that does not match the activation.');
	const { licence } = await installLicence(lease.latest, actorUserId, opts);
	const stored = await authPool().db.transaction(async (tx) => {
		const [row] = await tx
			.insert(licenceLeases)
			.values({
				licenceId: lease.licence_id,
				seq: lease.seq,
				document,
				token: encrypt(answer.token, undefined, `lease:${lease.licence_id}`)
			})
			.onConflictDoUpdate({
				target: licenceLeases.licenceId,
				set: {
					seq: sql`excluded.seq`,
					document: sql`excluded.document`,
					token: sql`excluded.token`,
					pendingRequest: null,
					contactAt: sql`now()`
				},
				setWhere: sql`${licenceLeases.seq} < excluded.seq`
			})
			.returning({ seq: licenceLeases.seq });
		if (!row) {
			const [held] = await tx
				.select({ document: licenceLeases.document })
				.from(licenceLeases)
				.where(eq(licenceLeases.licenceId, lease.licence_id));
			if (held?.document === document) return false;
			throw invalid('This server already holds a newer activation of this licence.');
		}
		await tx.insert(platformAudit).values({
			actorUserId,
			action: 'licence.activate',
			target: lease.licence_id,
			meta: { seq: lease.seq, version: lease.licence_version }
		});
		return true;
	});
	bustLicences();
	return { licence, activated: stored };
}

export async function leaseSummary(licenceId: string) {
	const [row] = await authPool()
		.db.select({ document: licenceLeases.document, contactAt: licenceLeases.contactAt })
		.from(licenceLeases)
		.where(eq(licenceLeases.licenceId, licenceId));
	if (!row) return null;
	try {
		const lease = readLease(row.document);
		return {
			status: lease.status,
			until: lease.expires_at.slice(0, 10),
			contact: row.contactAt.toISOString(),
			stale: Date.now() - row.contactAt.getTime() > STALE_AFTER_MS
		};
	} catch {
		return null;
	}
}

type Held = {
	licence_id: string;
	seq: number;
	token: string;
	pending_request: string;
	version: number;
	seats: number;
};

export async function heartbeatLeases(): Promise<void> {
	const portal = config().LICENCE_PORTAL_URL;
	if (!portal) return;
	await syncRevokedKids();
	const held = await authPool().sql<Held[]>`
		with s as (
			update licence_leases ll set pending_request = coalesce(ll.pending_request, gen_random_uuid())
			from (
				select licence_id, max(version) as version, (array_agg(bound_tenant_id))[1] as bound_tenant_id
				from licences where removed_at is null group by licence_id
			) li
			where li.licence_id = ll.licence_id
			returning ll.licence_id, ll.seq, ll.token, ll.pending_request, li.version, li.bound_tenant_id
		)
		select s.licence_id, s.seq, s.token, s.pending_request, s.version, u.seats
		from s cross join lateral licence_usage(s.bound_tenant_id) u`;
	const beat = (h: Held) =>
		heartbeat(portal, h).catch((err) =>
			log.warn({ err, licenceId: h.licence_id }, 'licence heartbeat failed; the lease keeps its current window')
		);
	const batches = Array.from({ length: Math.ceil(held.length / HEARTBEAT_BATCH) }, (_, i) =>
		held.slice(i * HEARTBEAT_BATCH, (i + 1) * HEARTBEAT_BATCH)
	);
	await batches.reduce<Promise<unknown>>(
		(done, batch) => done.then(() => Promise.all(batch.map(beat))),
		Promise.resolve()
	);
}

async function heartbeat(portal: string, h: Held) {
	const answer = await callPortal(
		portal,
		HEARTBEAT_PATH,
		{
			licence_id: h.licence_id,
			token: decrypt(h.token, undefined, `lease:${h.licence_id}`),
			request_id: h.pending_request,
			seq: h.seq,
			seats: h.seats
		},
		activateAnswer
	);
	const document = answer.lease.trim();
	const lease = readLease(document);
	const { instanceId } = await verifiedKey();
	if (lease.instance_id !== instanceId || lease.licence_id !== h.licence_id || lease.seq <= h.seq)
		throw invalid('The licence portal sent a lease that does not match this server.');
	if (Date.parse(lease.issued_at) > Date.now() + CLOCK_TOLERANCE)
		throw invalid('This lease is issued in the future. Check the server clock (NTP).');
	const [stored] = await authPool()
		.db.update(licenceLeases)
		.set({
			seq: lease.seq,
			document,
			token: encrypt(answer.token, undefined, `lease:${h.licence_id}`),
			pendingRequest: null,
			contactAt: new Date()
		})
		.where(
			and(
				eq(licenceLeases.licenceId, h.licence_id),
				eq(licenceLeases.seq, h.seq),
				eq(licenceLeases.pendingRequest, h.pending_request)
			)
		)
		.returning({ seq: licenceLeases.seq });
	if (!stored) return;
	if (lease.status !== 'active')
		log.warn({ licenceId: h.licence_id, status: lease.status }, 'licence lease not active');
	const keep = new Set(signingKids(document));
	const revoke = lease.revoked_kids.filter((k) => !keep.has(k));
	if (revoke.length)
		await authPool()
			.db.insert(licenceRevokedKids)
			.values(revoke.map((kid) => ({ kid })))
			.onConflictDoNothing();
	bustLicences();
	if (!lease.latest) return;
	const latest = readLicence(lease.latest);
	if (latest.id === h.licence_id && latest.version > h.version && latest.mode === 'online')
		await installLicence(lease.latest, null).catch((err) =>
			log.warn({ err, licenceId: h.licence_id }, 'the newer licence version from the portal did not install')
		);
}
