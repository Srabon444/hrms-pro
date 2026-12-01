import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVATE_PATH, HEARTBEAT_PATH, MOVE_PATH } from '../../src/lib/server/activation';
import { config } from '../../src/lib/server/config';
import { closePools, ownerPool } from '../../src/lib/server/db';
import { instanceIdentity, instanceIdOf, instanceSigner } from '../../src/lib/server/instance';
import {
	bustLicences,
	entitlements,
	installLicence,
	readLease,
	readLicence,
	rebindNewIdentity,
	syncRevokedKids
} from '../../src/lib/server/licence';
import { activateLicence, heartbeatLeases, leaseSummary, storeLease } from '../../src/lib/server/licence-online';
import { activate, createActivationCode, heartbeat } from '../../src/lib/server/portal/activations';
import { confirm, confirmationView, requestMove, sendConfirmation } from '../../src/lib/server/portal/confirmations';
import { closePortalPool, portalPool } from '../../src/lib/server/portal/db';
import {
	approveVersion,
	defaultTerms,
	issueLicence,
	reviseLicence,
	revokeLicence
} from '../../src/lib/server/portal/licences';
import type { StaffRole } from '../../src/lib/server/portal/schema';
import { createStaff, type Staff } from '../../src/lib/server/portal/staff';
import { POST } from '../../src/routes/portal/api/v1/activate/+server';
import { POST as BEAT } from '../../src/routes/portal/api/v1/heartbeat/+server';
import { POST as MOVE } from '../../src/routes/portal/api/v1/move/+server';
import { addMember, seedTenant } from '../../src/lib/server/platform/tenants';
import { loadAccess } from '../../src/lib/server/rbac/access';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { actions, load } from '../../src/routes/t/[slug]/settings/licence/+page.server';
import { installTestLicence, signTest, testLicence } from '../licence';
import { createTenant, createUser, TEST_LOCALE } from './helpers';
import { waitForMail } from '../mailpit';
import { sha256 } from '../../src/lib/server/auth/crypto';
import { setCustomerContact } from '../../src/lib/server/portal/licences';
import nodemailer from 'nodemailer';

const app = () => ownerPool().sql;
const portal = () => portalPool().sql;
let n = 0;
let ip = '198.51.100.1';

async function person(...roles: StaffRole[]): Promise<Staff> {
	const email = `act${++n}-${Date.now()}@vendor.test`;
	const { id } = await createStaff({ email, name: `Staff ${n}`, roles }, null);
	return { id, email, name: `Staff ${n}`, roles };
}

const issuer = person('issuer');
const approver = person('approver');

async function onlineLicence(mode: 'online' | 'offline' = 'online', customer?: string) {
	const { instanceId, requestCode } = await instanceIdentity();
	await portal()`update licences set revoked_at = now() where instance_id = ${instanceId} and revoked_at is null`;
	const by = await person('issuer');
	const [{ id: customerId }] = customer
		? [{ id: customer }]
		: await portal()`
		insert into customers (id, name) values (gen_random_uuid(), ${`Online ${Date.now()}-${++n}`}) returning id`;
	const done = await issueLicence(
		{
			customerId,
			requestCode,
			scope: 'instance',
			tenantId: '',
			terms: { ...defaultTerms(), mode, seats: 1_000_000, maxTenants: 100_000, features: ['api'] }
		},
		by
	);
	if (done.status === 'pending') await approveVersion(done.licenceId, done.version, await person('approver'));
	return done.licenceId;
}

const ROUTES: Record<string, (e: never) => Response | Promise<Response>> = {
	[`http://localhost:4174${ACTIVATE_PATH}`]: POST,
	[`http://localhost:4174${HEARTBEAT_PATH}`]: BEAT,
	[`http://localhost:4174${MOVE_PATH}`]: MOVE
};

const viaRoute = () =>
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
		const route = ROUTES[String(url)];
		expect(route).toBeDefined();
		return route({ request: new Request(String(url), init), getClientAddress: () => ip } as never);
	});

async function signedBody(over: Record<string, unknown> = {}, key?: { publicKey: KeyObject; privateKey: KeyObject }) {
	const me = await instanceSigner();
	const publicKey = key ? key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') : me.publicKey;
	const body = JSON.stringify({
		code: 'HRMSC1.AAAAAAAAAAAAAAAAAAAAAAAA',
		instance_id: instanceIdOf(publicKey),
		public_key: publicKey,
		app_url: 'https://hr.example.com',
		app_version: '2026-11-29',
		sent_at: new Date().toISOString(),
		...over
	});
	const signature = key
		? sign(null, Buffer.from(`HRMSA1.${body}`), key.privateKey).toString('base64url')
		: me.sign(body);
	return { body, signature };
}

async function restore() {
	await app()`update licences set removed_at = now() where removed_at is null`;
	await installTestLicence();
}

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
	await restore();
	await closePortalPool();
	await closePools();
});

describe('online activation', () => {
	it('activates through the portal: signed lease, latest licence installed, tenants active, both sides audited', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		const tenants = await app()<{ id: string }[]>`select id from tenants where status = 'active' limit 3`;
		viaRoute();
		const done = await activateLicence(` ${code} `, null, { scope: 'instance' });
		expect(done).toMatchObject({ activated: true, licence: { id: licenceId, mode: 'online' } });
		const [row] = await app()`select seq, document, token from licence_leases where licence_id = ${licenceId}`;
		const lease = readLease(row.document);
		expect(lease).toMatchObject({ licence_id: licenceId, licence_version: 1, seq: 1, status: 'active' });
		expect(Date.parse(lease.expires_at) - Date.parse(lease.issued_at)).toBe(30 * 86_400_000);
		expect(row.token).not.toMatch(/^[A-Za-z0-9_-]{43}$/);
		const states = await entitlements(tenants.map((t) => t.id));
		for (const t of tenants) expect(states.get(t.id)).toMatchObject({ state: 'active', reasons: [] });
		expect(await leaseSummary(licenceId)).toMatchObject({ status: 'active', until: lease.expires_at.slice(0, 10) });
		const [audit] =
			await app()`select meta from platform_audit where action = 'licence.activate' and target = ${licenceId}`;
		expect(audit.meta).toMatchObject({ seq: 1, version: 1 });
		const [a] = await portal()`
			select instance_id, app_url, seq, activated_at from activations where licence_id = ${licenceId}`;
		expect(a).toMatchObject({ instance_id: lease.instance_id, app_url: config().APP_URL, seq: 1 });
		const acts = await portal()`select action, staff_id from audit where target = ${licenceId} order by id`;
		expect(acts.map((r) => r.action).slice(-2)).toEqual(['licence.activation_code', 'licence.activate']);
		expect(acts.at(-1)!.staff_id).toBeNull();
	});

	it('answers a retry of the same code from the same install with the same lease, and refuses any other install', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		viaRoute();
		const first = await activateLicence(code, null);
		expect(first.activated).toBe(true);
		const again = await activateLicence(code, null);
		expect(again.activated).toBe(false);
		expect((await app()`select seq from licence_leases where licence_id = ${licenceId}`)[0].seq).toBe(1);
		const stranger = generateKeyPairSync('ed25519');
		const r = await signedBody({ code }, stranger);
		await expect(activate(r.body, r.signature)).rejects.toMatchObject({
			status: 409,
			message: 'This activation code was already used.'
		});
		await revokeLicence(licenceId, await issuer);
		const mine = await signedBody({ code });
		await expect(activate(mine.body, mine.signature)).rejects.toMatchObject({ status: 409, code: 'licence_revoked' });
	});

	it('hides signing key problems from callers', async () => {
		vi.resetModules();
		vi.doMock('../../src/lib/server/portal/signing', () => ({
			leaseSigners: () => {
				throw new Error('ENOENT: no such file or directory, open /srv/secrets/lease.pem');
			}
		}));
		const fresh = await import('../../src/lib/server/portal/activations');
		const req = await signedBody();
		const err = await fresh.activate(req.body, req.signature).catch((e: unknown) => e);
		vi.doUnmock('../../src/lib/server/portal/signing');
		expect(err).toMatchObject({ status: 503, code: 'no_signing_key' });
		expect((err as Error).message).not.toContain('/srv');
	});

	it('refuses unsigned, tampered, stale and foreign requests, bad codes and offline or revoked licences', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		const ok = await signedBody({ code });
		ip = '198.51.100.3';
		await expect(activate(ok.body, null)).rejects.toMatchObject({ status: 401 });
		await expect(activate(ok.body.replace('hr.example', 'hx.example'), ok.signature)).rejects.toMatchObject({
			status: 401
		});
		await expect(
			activate(
				ok.body,
				ok.signature.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))
			)
		).rejects.toMatchObject({ status: 401 });
		await expect(activate('{"code":1}', ok.signature)).rejects.toMatchObject({ status: 400 });
		await expect(activate('nope', ok.signature)).rejects.toMatchObject({ status: 400 });
		const old = await signedBody({ code, sent_at: new Date(Date.now() - 11 * 60_000).toISOString() });
		await expect(activate(old.body, old.signature)).rejects.toMatchObject({ status: 400, code: 'clock' });
		for (const app_url of ['ftp://a/b', 'javascript:alert(1)', 'file:///etc/passwd']) {
			const odd = await signedBody({ code, app_url });
			await expect(activate(odd.body, odd.signature)).rejects.toMatchObject({ status: 400, code: 'bad_request' });
		}
		const wrong = await signedBody();
		await expect(activate(wrong.body, wrong.signature)).rejects.toMatchObject({ status: 404 });
		const stranger = generateKeyPairSync('ed25519');
		const foreign = await signedBody({ code }, stranger);
		ip = '198.51.100.4';
		await expect(activate(foreign.body, foreign.signature)).rejects.toMatchObject({
			status: 409,
			code: 'other_install'
		});
		await portal()`update activations set expires_at = now() - interval '1 second' where licence_id = ${licenceId}`;
		await expect(activate(ok.body, ok.signature)).rejects.toMatchObject({ status: 404 });
		const fresh = await createActivationCode(licenceId, await issuer);
		await revokeLicence(licenceId, await issuer);
		const late = await signedBody({ code: fresh });
		await expect(activate(late.body, late.signature)).rejects.toMatchObject({
			status: 409,
			code: 'licence_revoked'
		});
		await expect(createActivationCode(licenceId, await issuer)).rejects.toMatchObject({ status: 409 });
		await expect(createActivationCode(await onlineLicence('offline'), await issuer)).rejects.toMatchObject({
			code: 'not_online'
		});
		await expect(createActivationCode(licenceId, await approver)).rejects.toMatchObject({ status: 403 });
		expect(
			await portal()`select 1 from activations where activated_at is not null and licence_id = ${licenceId}`
		).toEqual([]);
	});

	it('limits activation attempts per address', async () => {
		const bad = await signedBody();
		ip = '198.51.100.99';
		const call = (body: string, headers: Record<string, string> = {}) =>
			POST({
				request: new Request(`http://localhost:4174${ACTIVATE_PATH}`, {
					method: 'POST',
					headers: { 'x-hrms-signature': bad.signature, ...headers },
					body
				}),
				getClientAddress: () => ip
			} as never);
		const big = 'x'.repeat(5000);
		const first = await call(big);
		expect(first.status).toBe(413);
		const tries = await Promise.all(Array.from({ length: 11 }, () => call(bad.body)));
		expect(tries.map((r) => r.status).sort()).toEqual([...Array(9).fill(404), 429, 429]);
		expect((await call(big)).status).toBe(429);
		expect(await tries.find((r) => r.status === 429)!.json()).toMatchObject({ code: 'limited' });
	});

	it('serialises concurrent activations: one code twice gives one lease, two codes give rising sequence numbers', async () => {
		const licenceId = await onlineLicence();
		const issuing = await issuer;
		const [c1, c2, c3] = await Promise.all([1, 2, 3].map(() => createActivationCode(licenceId, issuing)));
		ip = '198.51.100.5';
		const one = await signedBody({ code: c1 });
		const [a, b] = await Promise.all([activate(one.body, one.signature), activate(one.body, one.signature)]);
		expect(a).toEqual(b);
		const two = await signedBody({ code: c2 });
		const three = await signedBody({ code: c3 });
		const [x, y] = await Promise.all([activate(two.body, two.signature), activate(three.body, three.signature)]);
		expect([readLease(x.lease).seq, readLease(y.lease).seq].sort()).toEqual([2, 3]);
		const rows = await portal()<{ seq: number; revoked: boolean }[]>`
			select seq, revoked_at is not null as revoked from activations where licence_id = ${licenceId} order by seq`;
		expect(rows.map((r) => r.revoked)).toEqual([true, true, false]);
		const [lo, hi] = [x, y].sort((p, q) => readLease(p.lease).seq - readLease(q.lease).seq);
		expect(await storeLease(hi, null)).toMatchObject({ activated: true });
		await expect(storeLease(lo, null)).rejects.toThrow('already holds a newer activation');
		await expect(storeLease(a, null)).rejects.toThrow('already holds a newer activation');
		expect(await storeLease(hi, null)).toMatchObject({ activated: false });
		expect((await app()`select seq from licence_leases where licence_id = ${licenceId}`)[0].seq).toBe(3);
	});

	it('stores only active leases for this install that carry the matching online licence', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		ip = '198.51.100.6';
		const req = await signedBody({ code });
		const good = await activate(req.body, req.signature);
		const lease = readLease(good.lease);
		const { signLease } = await import('../../src/lib/server/licence');
		const { TEST_SIGNERS } = await import('../licence-test-preload.mjs');
		const forged = (over: object) => ({
			...good,
			lease: signLease({ ...lease, seq: 50, ...over }, [TEST_SIGNERS.lease])
		});
		await expect(storeLease(forged({ instance_id: 'B'.repeat(43) }), null)).rejects.toThrow('another installation');
		await expect(storeLease(forged({ status: 'revoked' }), null)).rejects.toThrow('did not activate');
		await expect(storeLease(forged({ latest: undefined }), null)).rejects.toThrow('did not activate');
		await expect(storeLease(forged({ licence_version: 2 }), null)).rejects.toThrow('does not match');
		const ahead = Date.now() + 100 * 3_600_000;
		await expect(
			storeLease(
				forged({ issued_at: new Date(ahead).toISOString(), expires_at: new Date(ahead + 86_400_000).toISOString() }),
				null
			)
		).rejects.toThrow('issued in the future');
		const offline = signTest(testLicence(lease.instance_id, { id: licenceId }));
		await expect(storeLease(forged({ latest: offline }), null)).rejects.toThrow('does not match');
		await expect(storeLease({ ...good, lease: good.lease.replace('HRMSE1', 'HRMSL1') }, null)).rejects.toThrow(
			'not a lease'
		);
		expect(await app()`select 1 from licence_leases where licence_id = ${licenceId}`).toEqual([]);
	});

	it('lets the owner activate from Settings, and shows the lease there', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		const t = await createTenant('act');
		await withTenant(systemCtx(t.id), (tx) => seedTenant(tx, t.id, TEST_LOCALE));
		const u = await createUser();
		const id = await withTenant(systemCtx(t.id), (tx) => addMember(tx, t.id, u.id, ['owner']));
		const locals = {
			user: { userId: u.id, sessionId: 's', totpEnabled: false },
			tenant: { id: t.id, slug: t.slug, name: t.slug },
			membership: { id, status: 'active' },
			access: await loadAccess(t.id, { id, status: 'active', employeeId: null }),
			requestId: 'r1'
		};
		const body = new FormData();
		body.set('code', code);
		ip = '198.51.100.7';
		viaRoute();
		const run = actions.activate as (e: unknown) => Promise<unknown>;
		expect(await run({ request: new Request('http://x', { method: 'POST', body }), locals })).toMatchObject({
			done: expect.stringMatching(/version 1\) activated\.$/)
		});
		const page = (await (load as (e: unknown) => Promise<unknown>)({ locals })) as Record<string, unknown>;
		expect(page).toMatchObject({ state: 'active', licence: { mode: 'online' }, lease: { status: 'active' } });
		const again = new FormData();
		again.set('code', 'not a code');
		expect(await run({ request: new Request('http://x', { method: 'POST', body: again }), locals })).toMatchObject({
			status: 400,
			data: { message: 'Enter the activation code from your vendor.' }
		});
	});

	it('turns down activation without a portal address or with a malformed code before calling out', async () => {
		const spy = viaRoute();
		await expect(activateLicence('HRMSC1.short', null)).rejects.toMatchObject({ status: 400 });
		expect(spy).not.toHaveBeenCalled();
		spy.mockResolvedValueOnce(new Response('{"message":"Portal says no."}', { status: 409 }));
		await expect(activateLicence('HRMSC1.AAAAAAAAAAAAAAAAAAAAAAAA', null)).rejects.toMatchObject({
			message: 'Portal says no.'
		});
		spy.mockResolvedValueOnce(new Response('{"lease":"x"}', { status: 200 }));
		await expect(activateLicence('HRMSC1.AAAAAAAAAAAAAAAAAAAAAAAA', null)).rejects.toThrow('cannot read');
		spy.mockRejectedValueOnce(new Error('ECONNREFUSED'));
		await expect(activateLicence('HRMSC1.AAAAAAAAAAAAAAAAAAAAAAAA', null)).rejects.toMatchObject({ status: 502 });
	});
});

async function activated() {
	const licenceId = await onlineLicence();
	const code = await createActivationCode(licenceId, await issuer);
	const req = await signedBody({ code });
	const first = await activate(req.body, req.signature);
	return { licenceId, code, token: first.token, lease: readLease(first.lease) };
}

async function beat(licenceId: string, token: string, over: Record<string, unknown> = {}) {
	const req = await signedBody({
		code: undefined,
		licence_id: licenceId,
		token,
		request_id: crypto.randomUUID(),
		seq: 1,
		seats: 3,
		...over
	});
	return heartbeat(req.body, req.signature);
}

describe('licence heartbeat', () => {
	it('renews the lease every heartbeat, installs a newer approved version and records last contact on both sides', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		ip = '198.51.100.20';
		viaRoute();
		await activateLicence(code, null, { scope: 'instance' });
		await app()`update licence_leases set contact_at = now() - interval '3 days' where licence_id = ${licenceId}`;
		expect(await leaseSummary(licenceId)).toMatchObject({ stale: true });
		const { requestCode } = await instanceIdentity();
		const v2 = await reviseLicence(
			licenceId,
			{
				requestCode,
				terms: { ...defaultTerms(), mode: 'online', seats: 2_000_000, maxTenants: 100_000, features: ['api'] }
			},
			await issuer
		);
		if (v2.status === 'pending') await approveVersion(licenceId, v2.version, await approver);
		await heartbeatLeases();
		const [row] = await app()`
			select seq, document, pending_request, contact_at > now() - interval '1 minute' as fresh
			from licence_leases where licence_id = ${licenceId}`;
		expect(row).toMatchObject({ seq: 2, pending_request: null, fresh: true });
		expect(readLease(row.document)).toMatchObject({ status: 'active', licence_version: 2 });
		const [live] =
			await app()`select max(version) as version from licences where licence_id = ${licenceId} and removed_at is null`;
		expect(live.version).toBe(2);
		expect(await leaseSummary(licenceId)).toMatchObject({ status: 'active', stale: false });
		const [a] = await portal()`
			select last_seats, last_seen_at > now() - interval '1 minute' as seen from activations where licence_id = ${licenceId}`;
		expect(a.seen).toBe(true);
		expect(a.last_seats).toBeGreaterThanOrEqual(0);
		await heartbeatLeases();
		expect((await app()`select seq from licence_leases where licence_id = ${licenceId}`)[0].seq).toBe(3);
		await restore();
	});

	it('answers a repeated request id with the same lease and refuses it for another token', async () => {
		const { licenceId, token } = await activated();
		ip = '198.51.100.21';
		const req = await signedBody({
			code: undefined,
			licence_id: licenceId,
			token,
			request_id: crypto.randomUUID(),
			seq: 1,
			seats: 1
		});
		const [x, y] = await Promise.all([heartbeat(req.body, req.signature), heartbeat(req.body, req.signature)]);
		expect(x).toEqual(y);
		expect(readLease(x.lease)).toMatchObject({ seq: 2, status: 'active' });
		const reuse = JSON.parse(req.body).request_id;
		await expect(beat(licenceId, x.token, { request_id: reuse })).rejects.toMatchObject({ status: 400 });
		await expect(beat(licenceId, 'A'.repeat(43))).rejects.toMatchObject({ status: 401, code: 'unknown_token' });
		const stranger = generateKeyPairSync('ed25519');
		const foreign = await signedBody(
			{ code: undefined, licence_id: licenceId, token: x.token, request_id: crypto.randomUUID(), seq: 1, seats: 1 },
			stranger
		);
		await expect(heartbeat(foreign.body, foreign.signature)).rejects.toMatchObject({ status: 401 });
	});

	it('flags a copy that reuses a spent token, never renews it, and promotes it once the original is silent for two days', async () => {
		const { licenceId, code, token: t1 } = await activated();
		ip = '198.51.100.22';
		const p2 = await beat(licenceId, t1);
		const again = await signedBody({ code });
		await expect(activate(again.body, again.signature)).rejects.toMatchObject({ code: 'activation_used' });
		const c1 = await beat(licenceId, t1);
		const clone = readLease(c1.lease);
		expect(clone.status).toBe('clone_suspected');
		expect(Date.parse(clone.expires_at) - Date.parse(clone.issued_at)).toBe(7 * 86_400_000);
		const c2 = await beat(licenceId, c1.token);
		expect(readLease(c2.lease)).toMatchObject({
			status: 'clone_suspected',
			expires_at: clone.expires_at,
			issued_at: clone.issued_at
		});
		const p3 = await beat(licenceId, p2.token);
		expect(readLease(p3.lease).status).toBe('active');
		await expect(beat(licenceId, t1)).rejects.toMatchObject({ status: 409, code: 'clone_limit' });
		const acts = await portal()`select action from audit where target = ${licenceId} and action like 'licence.clone%'`;
		expect(acts.map((r) => r.action)).toEqual(['licence.clone_suspected']);
		await portal()`update activations set last_seen_at = now() - interval '49 hours' where licence_id = ${licenceId}`;
		const promoted = await beat(licenceId, c2.token);
		expect(readLease(promoted.lease).status).toBe('active');
		const [a] = await portal()`select clone_until from activations where licence_id = ${licenceId}`;
		expect(a.clone_until).toBeNull();
		await expect(beat(licenceId, p3.token)).rejects.toMatchObject({ status: 409, code: 'clone_limit' });
		await expect(beat(licenceId, c2.token)).rejects.toMatchObject({ status: 401 });
		expect(readLease((await beat(licenceId, promoted.token)).lease).status).toBe('active');
		const after =
			await portal()`select action from audit where target = ${licenceId} and action like 'licence.clone%' order by id`;
		expect(after.map((r) => r.action)).toEqual(['licence.clone_suspected', 'licence.clone_promoted']);
	});

	it('sends a revoked lease once the vendor revokes the licence, and the server restricts', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		ip = '198.51.100.23';
		viaRoute();
		await activateLicence(code, null, { scope: 'instance' });
		const tenants = await app()<{ id: string }[]>`select id from tenants where status = 'active' limit 2`;
		await revokeLicence(licenceId, await issuer);
		await heartbeatLeases();
		const [row] = await app()`select document from licence_leases where licence_id = ${licenceId}`;
		expect(readLease(row.document)).toMatchObject({ status: 'revoked' });
		expect(readLease(row.document).latest).toBeUndefined();
		const states = await entitlements(tenants.map((t) => t.id));
		for (const t of tenants) expect(states.get(t.id)?.state).not.toBe('active');
		await restore();
	});

	it('keeps the held lease when the portal is down, refuses a stale lower lease, and retries with the same request id', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		ip = '198.51.100.24';
		const spy = viaRoute();
		await activateLicence(code, null, { scope: 'instance' });
		spy.mockRejectedValueOnce(new Error('ECONNREFUSED'));
		await heartbeatLeases();
		const [held] = await app()`select seq, pending_request from licence_leases where licence_id = ${licenceId}`;
		expect(held.seq).toBe(1);
		expect(held.pending_request).not.toBeNull();
		const sent: string[] = [];
		spy.mockImplementationOnce(async (url, init) => {
			sent.push(JSON.parse(String(init!.body)).request_id);
			return BEAT({ request: new Request(String(url), init), getClientAddress: () => ip } as never);
		});
		await heartbeatLeases();
		expect(sent).toContain(held.pending_request);
		expect((await app()`select seq from licence_leases where licence_id = ${licenceId}`)[0].seq).toBe(2);
		await restore();
	});

	it('stores revoked signing keys from the lease, never the key that signed it, and stops trusting them', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		ip = '198.51.100.25';
		const spy = viaRoute();
		await activateLicence(code, null, { scope: 'instance' });
		const { signLease } = await import('../../src/lib/server/licence');
		const { TEST_SIGNERS } = await import('../licence-test-preload.mjs');
		const [row] = await app()`select document from licence_leases where licence_id = ${licenceId}`;
		const held = readLease(row.document);
		const forged = signLease({ ...held, seq: 9, revoked_kids: ['t1', 'te1'] }, [TEST_SIGNERS.lease]);
		spy.mockResolvedValueOnce(Response.json({ lease: forged, token: 'B'.repeat(43) }));
		try {
			await heartbeatLeases();
			const kids = await app()<{ kid: string }[]>`select kid from licence_revoked_kids order by kid`;
			expect(kids.map((k) => k.kid)).toEqual(['t1']);
			await syncRevokedKids();
			expect(() => readLicence(signTest(testLicence(held.instance_id)))).toThrow('signature is not valid');
		} finally {
			await app()`delete from licence_revoked_kids`;
			await syncRevokedKids();
			await restore();
		}
	});

	it('starts a fresh request id after a re-activation, even when the last heartbeat answer was lost', async () => {
		const licenceId = await onlineLicence();
		const issuing = await issuer;
		const [c1, c2] = await Promise.all([1, 2].map(() => createActivationCode(licenceId, issuing)));
		ip = '198.51.100.26';
		const spy = viaRoute();
		await activateLicence(c1, null, { scope: 'instance' });
		spy.mockImplementationOnce(async (url, init) => {
			await BEAT({ request: new Request(String(url), init), getClientAddress: () => ip } as never);
			throw new Error('ECONNRESET');
		});
		await heartbeatLeases();
		await app()`update licence_leases set contact_at = now() - interval '3 days' where licence_id = ${licenceId}`;
		await activateLicence(c2, null, { scope: 'instance' });
		const [row] = await app()`select seq, pending_request from licence_leases where licence_id = ${licenceId}`;
		expect(row).toMatchObject({ seq: 3, pending_request: null });
		expect(await leaseSummary(licenceId)).toMatchObject({ stale: false });
		await heartbeatLeases();
		expect((await app()`select seq from licence_leases where licence_id = ${licenceId}`)[0].seq).toBe(4);
		await restore();
	});

	it('serialises a heartbeat against a new activation of the same licence without deadlocking', async () => {
		const { licenceId, token } = await activated();
		ip = '198.51.100.27';
		const issuing = await issuer;
		let current = token;
		for (let i = 0; i < 15; i++) {
			const code = await createActivationCode(licenceId, issuing);
			const req = await signedBody({ code });
			const results = await Promise.allSettled([beat(licenceId, current), activate(req.body, req.signature)]);
			for (const r of results)
				if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: expect.stringMatching(/^[a-z_]+$/) });
			current = results[1].status === 'fulfilled' ? results[1].value.token : current;
		}
	});

	it('prunes old answers whose next token was spent, and keeps an unanswered one for retries', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.28';
		const lost = await signedBody({
			code: undefined,
			licence_id: licenceId,
			token: t1,
			request_id: crypto.randomUUID(),
			seq: 1,
			seats: 1
		});
		const first = await heartbeat(lost.body, lost.signature);
		const spent = await beat(licenceId, first.token);
		await beat(licenceId, spent.token);
		await portal()`
			update heartbeats set created_at = now() - interval '8 days'
			where activation_id in (select id from activations where licence_id = ${licenceId})`;
		const clone = await beat(licenceId, t1);
		expect(readLease(clone.lease).status).toBe('clone_suspected');
		const left = await portal()<{ n: number }[]>`
			select count(*)::int as n from heartbeats
			where activation_id in (select id from activations where licence_id = ${licenceId})`;
		expect(left[0].n).toBe(2);
		const [pruned] = await portal()`
			select 1 from heartbeats where request_id = ${JSON.parse(lost.body).request_id}`;
		expect(pruned).toBeUndefined();
	});
});

async function contactFor(licenceId: string) {
	const email = `contact${++n}-${Date.now()}@customer.test`;
	await portal()`update customers set contact = ${email} where id = (select customer_id from licences where id = ${licenceId})`;
	return email;
}

async function mailedToken(to: string) {
	return (await waitForMail(to)).text.match(/\/portal\/confirm\/([\w-]+)/)![1];
}

const activationOf = async (licenceId: string) =>
	(
		await portal()<
			{ id: string }[]
		>`select id from activations where licence_id = ${licenceId} and activated_at is not null`
	)[0].id;

describe('server moves and restores', () => {
	it('asks to confirm a new server address: grace fixed at first sight, confirmed by the contact, back to active', async () => {
		const licenceId = await onlineLicence();
		const code = await createActivationCode(licenceId, await issuer);
		ip = '198.51.100.30';
		const spy = viaRoute();
		await activateLicence(code, null, { scope: 'instance' });
		const tenants = await app()<{ id: string }[]>`select id from tenants where status = 'active' limit 2`;
		await portal()`update activations set app_url = 'https://old.example.com' where licence_id = ${licenceId}`;
		await heartbeatLeases();
		const moved = readLease(
			(await app()`select document from licence_leases where licence_id = ${licenceId}`)[0].document
		);
		expect(moved.status).toBe('rebind_required');
		const [a] =
			await portal()`select app_url, pending_url, rebind_since from activations where licence_id = ${licenceId}`;
		expect(a).toMatchObject({ app_url: 'https://old.example.com', pending_url: config().APP_URL });
		expect(Date.parse(moved.grace_until!) - new Date(a.rebind_since).getTime()).toBe(14 * 86_400_000);
		for (const t of tenants)
			expect((await entitlements([t.id])).get(t.id)).toMatchObject({ state: 'grace', reasons: ['rebind'] });
		await heartbeatLeases();
		const again = readLease(
			(await app()`select document from licence_leases where licence_id = ${licenceId}`)[0].document
		);
		expect(again).toMatchObject({ status: 'rebind_required', grace_until: moved.grace_until });
		await portal()`update activations set rebind_since = now() - interval '15 days' where licence_id = ${licenceId}`;
		await heartbeatLeases();
		expect((await entitlements([tenants[0].id])).get(tenants[0].id)).toMatchObject({
			state: 'restricted',
			reasons: ['rebind']
		});
		spy.mockRestore();
		const to = await contactFor(licenceId);
		const activationId = await activationOf(licenceId);
		expect(await sendConfirmation(licenceId, activationId, 'address', await issuer)).toBe(to);
		const token = await mailedToken(to);
		expect(await confirmationView(token)).toMatchObject({ kind: 'address', detail: config().APP_URL });
		expect(await confirm(token, ip)).toEqual({ kind: 'address' });
		await expect(confirm(token, ip)).rejects.toMatchObject({ status: 404 });
		expect(await confirmationView(token)).toBeNull();
		const [after] =
			await portal()`select app_url, pending_url, rebind_since from activations where id = ${activationId}`;
		expect(after).toMatchObject({ app_url: config().APP_URL, pending_url: null, rebind_since: null });
		viaRoute();
		await heartbeatLeases();
		expect((await entitlements([tenants[0].id])).get(tenants[0].id)).toMatchObject({ state: 'active', reasons: [] });
		const acts = await portal()`select action, staff_id from audit where target = ${licenceId} order by id`;
		expect(acts.map((r) => r.action).filter((x) => /address|confirm/.test(x))).toEqual([
			'licence.address_changed',
			'licence.confirmation_sent',
			'licence.confirmed'
		]);
		await restore();
	});

	it('clears the address warning when the server returns to its address', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.31';
		const p2 = await beat(licenceId, t1, { app_url: 'https://new.example.com' });
		expect(readLease(p2.lease).status).toBe('rebind_required');
		const p3 = await beat(licenceId, p2.token, { app_url: 'https://third.example.com' });
		expect(readLease(p3.lease).grace_until).toBe(readLease(p2.lease).grace_until);
		const p4 = await beat(licenceId, p3.token);
		expect(readLease(p4.lease)).toMatchObject({ status: 'active' });
		expect(readLease(p4.lease).grace_until).toBeUndefined();
		const [a] = await portal()`select pending_url, rebind_since from activations where licence_id = ${licenceId}`;
		expect(a).toMatchObject({ pending_url: null, rebind_since: null });
	});

	it('guards confirmation emails and links: issuer only, real contact, something to confirm, newest link only, stale links refused', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.32';
		const activationId = await activationOf(licenceId);
		const by = await issuer;
		await expect(sendConfirmation(licenceId, activationId, 'address', await approver)).rejects.toMatchObject({
			status: 403
		});
		await expect(sendConfirmation(licenceId, activationId, 'address', by)).rejects.toMatchObject({
			code: 'nothing_to_confirm'
		});
		await expect(sendConfirmation(licenceId, activationId, 'restore', by)).rejects.toMatchObject({
			code: 'nothing_to_confirm'
		});
		const p2 = await beat(licenceId, t1, { app_url: 'https://moved.example.com' });
		await expect(sendConfirmation(licenceId, activationId, 'address', by)).rejects.toMatchObject({
			code: 'no_contact'
		});
		await expect(sendConfirmation(crypto.randomUUID(), activationId, 'address', by)).rejects.toMatchObject({
			status: 404
		});
		const to = await contactFor(licenceId);
		await sendConfirmation(licenceId, activationId, 'address', by);
		const old = await mailedToken(to);
		await sendConfirmation(licenceId, activationId, 'address', by);
		let fresh = await mailedToken(to);
		for (let i = 0; i < 20 && fresh === old; i++) fresh = await mailedToken(to);
		expect(fresh).not.toBe(old);
		await expect(confirm(old, ip)).rejects.toMatchObject({ status: 404 });
		await beat(licenceId, p2.token, { app_url: 'https://elsewhere.example.com' });
		await expect(confirm(fresh, ip)).rejects.toMatchObject({ status: 409, code: 'confirm_stale' });
		await expect(confirm('x'.repeat(200), ip)).rejects.toMatchObject({ status: 404 });
		const [row] = await portal()`select pending_url from activations where id = ${activationId}`;
		expect(row.pending_url).toBe('https://elsewhere.example.com');
		await portal()`update confirmations set expires_at = now() - interval '1 minute' where activation_id = ${activationId}`;
		expect(await confirmationView(fresh)).toBeNull();
	});

	it('promotes a restored copy at once when the contact confirms the restore', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.33';
		await beat(licenceId, t1);
		const c1 = await beat(licenceId, t1);
		expect(readLease(c1.lease).status).toBe('clone_suspected');
		const activationId = await activationOf(licenceId);
		const to = await contactFor(licenceId);
		await sendConfirmation(licenceId, activationId, 'restore', await issuer);
		const token = await mailedToken(to);
		expect(await confirmationView(token)).toMatchObject({ kind: 'restore' });
		expect(await confirm(token, ip)).toEqual({ kind: 'restore' });
		const promoted = await beat(licenceId, c1.token);
		expect(readLease(promoted.lease).status).toBe('active');
		const [a] = await portal()`select clone_until, restore_confirmed_at from activations where id = ${activationId}`;
		expect(a).toMatchObject({ clone_until: null, restore_confirmed_at: null });
		const [audit] = await portal()`
			select meta from audit where target = ${licenceId} and action = 'licence.clone_promoted'`;
		expect(audit.meta).toMatchObject({ confirmed: true });
	});

	it('continues from a token the portal issued after its last backup, once, and keeps the sequence rising', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.34';
		const p2 = await beat(licenceId, t1);
		const p3 = await beat(licenceId, p2.token);
		const p4 = await beat(licenceId, p3.token);
		expect(readLease(p4.lease).seq).toBe(4);
		const activationId = await activationOf(licenceId);
		await portal()`delete from heartbeats where activation_id = ${activationId}`;
		await portal()`delete from activation_tokens where hash in (${sha256(p3.token)}, ${sha256(p4.token)})`;
		await portal()`
			update activation_tokens set used = hash <> ${sha256(p2.token)}, created_at = now() - interval '1 hour'
			where activation_id = ${activationId}`;
		await portal()`update activations set seq = 2 where id = ${activationId}`;
		const back = await beat(licenceId, p4.token, { seq: 4 });
		expect(readLease(back.lease)).toMatchObject({ status: 'active', seq: 5 });
		await expect(beat(licenceId, p3.token, { seq: 3 })).rejects.toMatchObject({ status: 401, code: 'unknown_token' });
		expect(readLease((await beat(licenceId, back.token)).lease).seq).toBe(6);
		const restored =
			await portal()`select meta from audit where target = ${licenceId} and action = 'licence.token_restored'`;
		expect(restored).toHaveLength(1);
		await expect(beat(licenceId, 'A'.repeat(43))).rejects.toMatchObject({ code: 'unknown_token' });
	});

	it('refuses a restored token older than 30 days and caps the sequence jump', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.35';
		const p2 = await beat(licenceId, t1);
		const activationId = await activationOf(licenceId);
		await portal()`delete from heartbeats where activation_id = ${activationId}`;
		await portal()`delete from activation_tokens where hash = ${sha256(p2.token)}`;
		await portal()`update activation_tokens set used = false, created_at = now() - interval '1 hour' where activation_id = ${activationId}`;
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 86_400_000 });
		try {
			await expect(beat(licenceId, p2.token)).rejects.toMatchObject({ code: 'unknown_token' });
		} finally {
			vi.useRealTimers();
		}
		const back = await beat(licenceId, p2.token, { seq: 999_999_999 });
		expect(readLease(back.lease).seq).toBe(2 + 100_000 + 1);
	});

	it('lets the newest token issued before a portal restore win over a stale copy that came first', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.36';
		const p2 = await beat(licenceId, t1);
		const p3 = await beat(licenceId, p2.token);
		const p4 = await beat(licenceId, p3.token);
		const activationId = await activationOf(licenceId);
		await portal()`delete from heartbeats where activation_id = ${activationId}`;
		await portal()`delete from activation_tokens where hash in (${sha256(p3.token)}, ${sha256(p4.token)})`;
		await portal()`update activation_tokens set used = hash <> ${sha256(p2.token)} where activation_id = ${activationId}`;
		const stale = await beat(licenceId, p3.token, { seq: 3 });
		expect(readLease(stale.lease).status).toBe('active');
		const legit = await beat(licenceId, p4.token, { seq: 4 });
		expect(readLease(legit.lease).status).toBe('active');
		expect(readLease((await beat(licenceId, stale.token)).lease).status).toBe('clone_suspected');
		const next = await beat(licenceId, legit.token);
		expect(readLease(next.lease).status).toBe('active');
		await expect(beat(licenceId, p3.token, { seq: 3 })).rejects.toMatchObject({ code: 'clone_limit' });
	});

	it('accepts a forgotten token issued moments after the last one the portal kept, and a heartbeat without seq', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.37';
		const p2 = await beat(licenceId, t1, { seq: undefined });
		const p3 = await beat(licenceId, p2.token);
		await portal()`delete from heartbeats where token_hash = ${sha256(p2.token)}`;
		await portal()`delete from activation_tokens where hash = ${sha256(p3.token)}`;
		await portal()`update activation_tokens set used = false where hash = ${sha256(p2.token)}`;
		expect(readLease((await beat(licenceId, p3.token, { seq: undefined })).lease).status).toBe('active');
	});

	it('keeps the old link when a new confirmation email fails, and refuses links on a revoked licence', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.38';
		await beat(licenceId, t1, { app_url: 'https://moved.example.com' });
		const activationId = await activationOf(licenceId);
		const to = await contactFor(licenceId);
		await sendConfirmation(licenceId, activationId, 'address', await issuer);
		const first = await mailedToken(to);
		const proto = Object.getPrototypeOf(nodemailer.createTransport({ jsonTransport: true }));
		const down = vi.spyOn(proto, 'sendMail').mockRejectedValueOnce(new Error('smtp down'));
		try {
			await expect(sendConfirmation(licenceId, activationId, 'address', await issuer)).rejects.toMatchObject({
				status: 502,
				code: 'mail_failed'
			});
		} finally {
			down.mockRestore();
		}
		expect(await confirmationView(first)).toMatchObject({ kind: 'address' });
		const sent = await portal()`
			select count(*)::int as n from audit where target = ${licenceId} and action = 'licence.confirmation_sent'`;
		expect(sent[0].n).toBe(1);
		await revokeLicence(licenceId, await issuer);
		expect(await confirmationView(first)).toBeNull();
		await expect(confirm(first, ip)).rejects.toMatchObject({ status: 404 });
		const [a] = await portal()`select app_url from activations where id = ${activationId}`;
		expect(a.app_url).not.toBe('https://moved.example.com');
	});

	it('voids live links when the contact changes and audits the change', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.39';
		await beat(licenceId, t1, { app_url: 'https://moved.example.com' });
		const to = await contactFor(licenceId);
		await sendConfirmation(licenceId, await activationOf(licenceId), 'address', await issuer);
		const token = await mailedToken(to);
		const [{ customer_id }] = await portal()`select customer_id from licences where id = ${licenceId}`;
		await setCustomerContact(customer_id, 'new-contact@customer.test', await issuer);
		expect(await confirmationView(token)).toBeNull();
		const [audit] = await portal()`
			select meta from audit where target = ${customer_id} and action = 'customer.contact' order by id desc limit 1`;
		expect(audit.meta).toEqual({ from: to, to: 'new-contact@customer.test' });
	});

	it('promotes a copy that took over at a new address only to a confirm-the-address lease', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.40';
		await beat(licenceId, t1);
		const c1 = await beat(licenceId, t1);
		const [before] = await portal()`select app_url from activations where licence_id = ${licenceId}`;
		await portal()`update activations set last_seen_at = now() - interval '49 hours' where licence_id = ${licenceId}`;
		const took = await beat(licenceId, c1.token, { app_url: 'https://thief.example.com' });
		expect(readLease(took.lease).status).toBe('rebind_required');
		const [a] =
			await portal()`select app_url, pending_url, clone_until from activations where licence_id = ${licenceId}`;
		expect(a).toMatchObject({ app_url: before.app_url, pending_url: 'https://thief.example.com', clone_until: null });
	});
});

const newServer = () => generateKeyPairSync('ed25519');

async function askMove(licenceId: string, key = newServer(), appUrl = 'https://new.example.com') {
	const req = await signedBody({ code: undefined, licence_id: licenceId, app_url: appUrl }, key);
	return { key, answer: await requestMove(req.body, req.signature) };
}

describe('moving a licence to a new server', () => {
	it('moves an online licence once the contact confirms, and the old server loses it', async () => {
		const { licenceId, token: t1 } = await activated();
		ip = '198.51.100.50';
		const to = await contactFor(licenceId);
		const { key, answer } = await askMove(licenceId);
		expect(answer.sent_to).toBe('the licence contact');
		const token = await mailedToken(to);
		expect(await confirmationView(token)).toMatchObject({ kind: 'move', detail: 'https://new.example.com' });
		const done = await confirm(token, ip);
		expect(done).toMatchObject({ kind: 'move', code: expect.stringMatching(/^HRMSC1\./) });
		const newId = instanceIdOf(key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'));
		const [moved] = await portal()`select id, instance_id, revoked_at from licences where moved_from = ${licenceId}`;
		expect(moved).toMatchObject({ instance_id: newId, revoked_at: null });
		const [old] = await portal()`select revoked_at from licences where id = ${licenceId}`;
		expect(old.revoked_at).not.toBeNull();
		const [v] =
			await portal()`select status, requested_by, decided_by, payload from licence_versions where licence_id = ${moved.id}`;
		const [was] = await portal()`
			select payload from licence_versions where licence_id = ${licenceId} and status = 'signed' order by version desc limit 1`;
		expect(v).toMatchObject({ status: 'signed', requested_by: null, decided_by: null });
		expect(v.payload).toMatchObject({
			id: moved.id,
			version: 1,
			instance_id: newId,
			seats: was.payload.seats,
			expires_at: was.payload.expires_at,
			kind: was.payload.kind,
			mode: 'online'
		});
		const req = await signedBody({ code: done.code, app_url: 'https://new.example.com' }, key);
		const lease = readLease((await activate(req.body, req.signature)).lease);
		expect(lease).toMatchObject({ licence_id: moved.id, instance_id: newId, status: 'active' });
		expect(readLease((await beat(licenceId, t1)).lease).status).toBe('revoked');
		await expect(confirm(token, ip)).rejects.toMatchObject({ status: 404 });
		const acts = await portal()`select action from audit where target in (${licenceId}, ${moved.id}) order by id`;
		expect(acts.map((r) => r.action)).toEqual(
			expect.arrayContaining(['licence.confirmation_sent', 'licence.sign', 'licence.revoke', 'licence.confirmed'])
		);
	});

	it('refuses a move without a contact, from the same server, for an offline licence, unsigned, revoked, or again within the hour', async () => {
		const { licenceId } = await activated();
		ip = '198.51.100.51';
		await expect(askMove(licenceId)).rejects.toMatchObject({ code: 'no_contact' });
		const to = await contactFor(licenceId);
		const same = await signedBody({ code: undefined, licence_id: licenceId });
		await expect(requestMove(same.body, same.signature)).rejects.toMatchObject({ code: 'same_install' });
		const forged = await signedBody({ code: undefined, licence_id: licenceId }, newServer());
		await expect(requestMove(forged.body, 'A'.repeat(86))).rejects.toMatchObject({ status: 401 });
		await askMove(licenceId);
		await mailedToken(to);
		await expect(askMove(licenceId)).rejects.toMatchObject({ status: 429, code: 'move_pending' });
		await expect(askMove(crypto.randomUUID())).rejects.toMatchObject({ status: 404 });
		const offline = await onlineLicence('offline');
		await contactFor(offline);
		await expect(askMove(offline)).rejects.toMatchObject({ code: 'not_online' });
		await revokeLicence(offline, await issuer);
		await expect(askMove(offline)).rejects.toMatchObject({ status: 404 });
	});

	it('allows four moves a year per customer, then asks for the vendor and changes nothing', async () => {
		let { licenceId } = await activated();
		ip = '198.51.100.52';
		const to = await contactFor(licenceId);
		for (let i = 0; i < 4; i++) {
			await askMove(licenceId);
			await confirm(await mailedToken(to), ip);
			[{ id: licenceId }] = await portal()<{ id: string }[]>`select id from licences where moved_from = ${licenceId}`;
		}
		await expect(askMove(licenceId)).rejects.toMatchObject({ status: 409, code: 'move_limit' });
		const [l] = await portal()`select revoked_at from licences where id = ${licenceId}`;
		expect(l.revoked_at).toBeNull();
	});

	it('counts the yearly limit across licences confirmed at the same time', async () => {
		let { licenceId } = await activated();
		ip = '198.51.100.54';
		const to = await contactFor(licenceId);
		const [{ customer_id: customer }] = await portal()`select customer_id from licences where id = ${licenceId}`;
		for (let i = 0; i < 3; i++) {
			await askMove(licenceId);
			await confirm(await mailedToken(to), ip);
			[{ id: licenceId }] = await portal()<{ id: string }[]>`select id from licences where moved_from = ${licenceId}`;
		}
		const other = await onlineLicence('online', customer);
		await askMove(licenceId);
		const first = await mailedToken(to);
		await askMove(other);
		const second = await mailedToken(to);
		const results = await Promise.allSettled([confirm(first, ip), confirm(second, ip)]);
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
		expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'move_limit' } });
		const [{ n }] = await portal()`
			select count(*)::int as n from licences where customer_id = ${customer} and moved_from is not null`;
		expect(n).toBe(4);
	});

	it('refuses before mailing when the new server already has a licence, and on confirm once the licence expired', async () => {
		const { licenceId } = await activated();
		ip = '198.51.100.55';
		const to = await contactFor(licenceId);
		const { key } = await askMove(licenceId);
		await confirm(await mailedToken(to), ip);
		const [{ id: moved }] = await portal()<{ id: string }[]>`select id from licences where moved_from = ${licenceId}`;
		const again = await onlineLicence();
		await contactFor(again);
		const sent = await portal()`select count(*)::int as n from confirmations where licence_id = ${again}`;
		await expect(askMove(again, key)).rejects.toMatchObject({ code: 'install_has_licence' });
		expect(await portal()`select count(*)::int as n from confirmations where licence_id = ${again}`).toEqual(sent);
		const contact = await contactFor(moved);
		await askMove(moved);
		const token = await mailedToken(contact);
		const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 365 * 86_400_000);
		try {
			await expect(confirm(token, ip)).rejects.toMatchObject({ code: 'licence_expired' });
		} finally {
			later.mockRestore();
		}
	});

	it('keeps the first link working after a later request, and only one of them moves the licence', async () => {
		const { licenceId } = await activated();
		ip = '198.51.100.56';
		const to = await contactFor(licenceId);
		await askMove(licenceId);
		const first = await mailedToken(to);
		await portal()`update confirmations set created_at = created_at - interval '2 hours' where licence_id = ${licenceId}`;
		await askMove(licenceId, newServer(), 'https://other.example.com');
		const second = await mailedToken(to);
		expect(await confirmationView(first)).toMatchObject({ kind: 'move', detail: 'https://new.example.com' });
		await confirm(first, ip);
		expect(await confirmationView(second)).toBeNull();
		await expect(confirm(second, ip)).rejects.toMatchObject({ status: 409 });
		const moved = await portal()`select id from licences where moved_from = ${licenceId}`;
		expect(moved).toHaveLength(1);
	});

	it('confirms a move while the contact changes without a deadlock', async () => {
		const { licenceId } = await activated();
		ip = '198.51.100.57';
		const to = await contactFor(licenceId);
		await askMove(licenceId);
		const token = await mailedToken(to);
		const [{ customer_id: customer }] = await portal()`select customer_id from licences where id = ${licenceId}`;
		const results = await Promise.allSettled([
			confirm(token, ip),
			setCustomerContact(customer, `new${++n}@customer.test`, await issuer)
		]);
		for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'confirm_invalid' });
	});

	it('lets the owner ask from Settings and shows why the portal refused', async () => {
		const { licenceId } = await activated();
		ip = '198.51.100.53';
		await contactFor(licenceId);
		const t = await createTenant('mov');
		await withTenant(systemCtx(t.id), (tx) => seedTenant(tx, t.id, TEST_LOCALE));
		const u = await createUser();
		const id = await withTenant(systemCtx(t.id), (tx) => addMember(tx, t.id, u.id, ['owner']));
		const locals = {
			user: { userId: u.id, sessionId: 's', totpEnabled: false },
			tenant: { id: t.id, slug: t.slug, name: t.slug },
			membership: { id, status: 'active' },
			access: await loadAccess(t.id, { id, status: 'active', employeeId: null }),
			requestId: 'r1'
		};
		const run = actions.move as (e: unknown) => Promise<unknown>;
		const form = (v: string) => {
			const body = new FormData();
			body.set('licence', v);
			return { request: new Request('http://x', { method: 'POST', body }), locals };
		};
		const spy = viaRoute();
		try {
			expect(await run(form('not-an-id'))).toMatchObject({ status: 400 });
			expect(await run(form(licenceId))).toMatchObject({
				data: { message: 'This licence is already on this server.' }
			});
		} finally {
			spy.mockRestore();
		}
	});
});

describe('staging copy with a new identity', () => {
	it('needs the current id, then swaps the key and drops the lease and installed licences', async () => {
		await installTestLicence();
		const stray = crypto.randomUUID();
		await app()`insert into licence_leases (licence_id, seq, document, token) values (${stray}, 1, 'x', 'x')`;
		const [was] = await app()`select instance_id, public_key, private_key from instance`;
		const leases = await app()`select * from licence_leases`;
		const live = await app()<{ id: string }[]>`select id from licences where removed_at is null`;
		expect(live.length).toBeGreaterThan(0);
		expect(leases.length).toBeGreaterThan(0);
		try {
			await expect(rebindNewIdentity(crypto.randomUUID())).rejects.toMatchObject({ code: 'confirm_mismatch' });
			expect((await instanceIdentity()).instanceId).toBe(was.instance_id);
			const { from, to } = await rebindNewIdentity(was.instance_id);
			expect(from).toBe(was.instance_id);
			expect(to).not.toBe(was.instance_id);
			const me = await instanceSigner();
			expect(me.instanceId).toBe(to);
			expect(instanceIdOf(me.publicKey)).toBe(to);
			expect(await app()`select 1 from licence_leases`).toHaveLength(0);
			expect(await app()`select 1 from licences where removed_at is null`).toHaveLength(0);
			await expect(installLicence(signTest(testLicence(was.instance_id)), null)).rejects.toThrow(
				'another installation'
			);
			expect(await app()`select 1 from licences where removed_at is null`).toHaveLength(0);
			const [audit] = await app()`
				select meta from platform_audit where action = 'licence.rebind' and target = ${to}`;
			expect(audit.meta).toMatchObject({ from: was.instance_id });
		} finally {
			await app()`update instance set instance_id = ${was.instance_id}, public_key = ${was.public_key}, private_key = ${was.private_key}`;
			for (const l of leases) await app()`insert into licence_leases ${app()(l)} on conflict do nothing`;
			if (live.length) await app()`update licences set removed_at = null where id in ${app()(live.map((l) => l.id))}`;
			await app()`delete from licence_leases where licence_id = ${stray}`;
			bustLicences();
		}
	});
});
