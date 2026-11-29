import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVATE_PATH } from '../../src/lib/server/activation';
import { config } from '../../src/lib/server/config';
import { closePools, ownerPool } from '../../src/lib/server/db';
import { instanceIdentity, instanceIdOf, instanceSigner } from '../../src/lib/server/instance';
import { entitlements, readLease } from '../../src/lib/server/licence';
import { activateLicence, leaseSummary, storeLease } from '../../src/lib/server/licence-online';
import { activate, createActivationCode } from '../../src/lib/server/portal/activations';
import { closePortalPool, portalPool } from '../../src/lib/server/portal/db';
import { approveVersion, defaultTerms, issueLicence, revokeLicence } from '../../src/lib/server/portal/licences';
import type { StaffRole } from '../../src/lib/server/portal/schema';
import { createStaff, type Staff } from '../../src/lib/server/portal/staff';
import { POST } from '../../src/routes/portal/api/v1/activate/+server';
import { addMember, seedTenant } from '../../src/lib/server/platform/tenants';
import { loadAccess } from '../../src/lib/server/rbac/access';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { actions, load } from '../../src/routes/t/[slug]/settings/licence/+page.server';
import { installTestLicence, signTest, testLicence } from '../licence';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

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

async function onlineLicence(mode: 'online' | 'offline' = 'online') {
	const { instanceId, requestCode } = await instanceIdentity();
	await portal()`update licences set revoked_at = now() where instance_id = ${instanceId} and revoked_at is null`;
	const by = await issuer;
	const [{ id: customerId }] = await portal()`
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
	if (done.status === 'pending') await approveVersion(done.licenceId, done.version, await approver);
	return done.licenceId;
}

const viaRoute = () =>
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
		expect(String(url)).toBe(`http://localhost:4174${ACTIVATE_PATH}`);
		return POST({ request: new Request(String(url), init), getClientAddress: () => ip } as never);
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
