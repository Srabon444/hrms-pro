import { eq, sql } from 'drizzle-orm';
import { RELEASED_ON } from '../version';
import { ACTIVATE_PATH, activateAnswer, ACTIVATION_CODE, SIGNATURE_HEADER, type ActivateAnswer } from './activation';
import { encrypt } from './auth/crypto';
import { config } from './config';
import { authPool } from './db';
import { licenceLeases, platformAudit } from './db/schema';
import { AppError } from './errors';
import { instanceSigner } from './instance';
import {
	bustLicences,
	CLOCK_TOLERANCE,
	installLicence,
	invalid,
	readLease,
	readLicence,
	verifiedKey,
	type Licence
} from './licence';
import { testKeysLoaded } from './licence-test-hook';
import { SAFE_FETCH_TIMEOUT_MS, safeFetch, type SafeResponse } from './safe-fetch';

type Post = { method: 'POST'; headers: Record<string, string>; body: string };

const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//;

const send = (url: string, init: Post): Promise<SafeResponse> =>
	testKeysLoaded() && LOCAL.test(url)
		? fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(SAFE_FETCH_TIMEOUT_MS) }).then(
				async (r) => ({ status: r.status, body: await r.text() })
			)
		: safeFetch(url, init);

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
	const me = await instanceSigner();
	const body = JSON.stringify({
		code,
		instance_id: me.instanceId,
		public_key: me.publicKey,
		app_url: config().APP_URL,
		app_version: RELEASED_ON,
		sent_at: new Date().toISOString()
	});
	const res = await send(new URL(ACTIVATE_PATH, portal).href, {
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
			typeof said === 'string' && said
				? said.slice(0, 300)
				: `The licence portal refused the activation (${res.status}).`,
			400
		);
	}
	const answer = activateAnswer.safeParse(json);
	if (!answer.success) throw invalid('The licence portal sent an answer this version cannot read.');
	return storeLease(answer.data, actorUserId, opts);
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
				set: { seq: sql`excluded.seq`, document: sql`excluded.document`, token: sql`excluded.token` },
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
		.db.select({ document: licenceLeases.document, updatedAt: licenceLeases.updatedAt })
		.from(licenceLeases)
		.where(eq(licenceLeases.licenceId, licenceId));
	if (!row) return null;
	try {
		const lease = readLease(row.document);
		return { status: lease.status, until: lease.expires_at.slice(0, 10), contact: row.updatedAt.toISOString() };
	} catch {
		return null;
	}
}
