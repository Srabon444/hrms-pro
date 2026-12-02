import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { appPool, authPool, closePools, ownerPool } from '../../src/lib/server/db';
import { instanceKey } from '../../src/lib/server/instance';
import {
	assertWritable,
	bustLicences,
	entitlement,
	entitlements,
	installLicence,
	LICENCE_BLOCKED
} from '../../src/lib/server/licence';
import { licenceBlocks, licenceRefusal } from '../../src/lib/server/licence-gate';
import { addMember, seedTenant, setTenantStatus } from '../../src/lib/server/platform/tenants';
import { loadAccess } from '../../src/lib/server/rbac/access';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { actions as platformActions, load as platformLoad } from '../../src/routes/platform/+page.server';
import { actions, load } from '../../src/routes/t/[slug]/settings/licence/+page.server';
import { load as layoutLoad } from '../../src/routes/t/[slug]/+layout.server';
import { installTestLicence, signTest, testLicence, whileRestricted } from '../licence';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

const exec = promisify(execFile);
const sql = () => ownerPool().sql;

afterAll(async () => {
	await installTestLicence();
	await closePools();
});

const live = () =>
	sql()<{ licence_id: string; version: number; scope: string; bound_tenant_id: string | null }[]>`
		select licence_id, version, scope, bound_tenant_id from licences where removed_at is null order by installed_at`;

const form = (v: Record<string, string>) => {
	const f = new FormData();
	for (const [k, val] of Object.entries(v)) f.append(k, val);
	return f;
};

async function member(t: { id: string; slug: string }, roleKeys: string[]) {
	const u = await createUser();
	const id = await withTenant(systemCtx(t.id), (tx) => addMember(tx, t.id, u.id, roleKeys));
	return {
		user: { userId: u.id, sessionId: 's', totpEnabled: false },
		tenant: { id: t.id, slug: t.slug, name: t.slug },
		membership: { id, status: 'active' },
		access: await loadAccess(t.id, { id, status: 'active', employeeId: null }),
		requestId: 'r1'
	} as never;
}

async function seeded(prefix: string) {
	const t = await createTenant(prefix);
	await withTenant(systemCtx(t.id), (tx) => seedTenant(tx, t.id, TEST_LOCALE));
	return t;
}

const post = (fn: unknown, locals: unknown, body: FormData) =>
	(fn as (e: unknown) => Promise<unknown>)({ request: new Request('http://x', { method: 'POST', body }), locals });

describe('licence install', () => {
	it('prepareDatabase installs an active licence for this instance', async () => {
		const t = await createTenant('lic');
		bustLicences();
		expect(await entitlement(t.id)).toMatchObject({ state: 'active', reasons: [], host: false });
		const rows = await live();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ scope: 'instance', bound_tenant_id: null });
	});

	it('refuses other installs, missing tenants, replays of lower versions and reused versions', async () => {
		const { instanceId } = await instanceKey();
		const t = await createTenant('lic');
		await expect(installLicence(signTest(testLicence('C'.repeat(43))), null)).rejects.toThrow('another installation');
		const ghost = testLicence(instanceId, { scope: 'tenant', tenant_id: '00000000-0000-4000-8000-00000000dead' });
		delete ghost.max_tenants;
		delete ghost.host;
		await expect(installLicence(signTest(ghost), null)).rejects.toThrow('does not exist here');

		const v2 = testLicence(instanceId, { version: 2, seats: 50 });
		expect((await installLicence(signTest(v2), null)).result).toBe('installed');
		expect((await installLicence(signTest(v2), null)).result).toBe('unchanged');
		await expect(installLicence(signTest({ ...v2, seats: 51 }), null)).rejects.toThrow('different licence');
		await expect(installLicence(signTest({ ...v2, version: 1 }), null)).rejects.toThrow('newer version');
		expect((await entitlement(t.id)).licence?.seats).toBe(50);

		const v3 = { ...v2, version: 3, seats: 60 };
		await installLicence(signTest(v3), null);
		expect((await entitlement(t.id)).licence?.seats).toBe(60);
		expect((await live()).filter((r) => r.scope === 'instance').map((r) => r.version)).toEqual([2, 3]);

		const other = testLicence(instanceId, { seats: 70 });
		await installLicence(signTest(other), null);
		expect((await live()).map((r) => r.licence_id)).toEqual([other.id]);
		await expect(installLicence(signTest(v3), null)).rejects.toThrow('replaced earlier');
		await expect(installLicence(signTest(v2), null)).rejects.toThrow('replaced earlier');
		const older = testLicence(instanceId, { issued_at: new Date(Date.now() - 5 * 86_400_000).toISOString() });
		await expect(installLicence(signTest(older), null)).rejects.toThrow('issued later');
		const ahead = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
		await expect(installLicence(signTest(testLicence(instanceId, { issued_at: ahead(10) })), null)).rejects.toThrow(
			'issued in the future'
		);
		await expect(installLicence(signTest(testLicence(instanceId, { starts_at: ahead(10) })), null)).rejects.toThrow(
			'Install it on or after'
		);
		const audit =
			await sql()`select meta from platform_audit where action = 'licence.install' and target = ${other.id}`;
		expect(audit[0].meta).toMatchObject({ version: 1, scope: 'instance', replaced: 2 });
	});

	it('ignores a stored document whose bytes were edited in the database', async () => {
		const t = await createTenant('lic');
		const [row] = await sql()<{ id: string; document: string }[]>`
			select id, document from licences where removed_at is null and scope = 'instance'`;
		const [prefix, body, sig] = row.document.split('.');
		const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
		const forged = Buffer.from(JSON.stringify({ ...payload, seats: 999_999_999 })).toString('base64url');
		try {
			await sql()`update licences set document = ${`${prefix}.${forged}.${sig}`} where id = ${row.id}`;
			bustLicences();
			expect(await entitlement(t.id)).toMatchObject({ state: 'restricted', reasons: ['no_licence'] });
		} finally {
			await sql()`update licences set document = ${row.document} where id = ${row.id}`;
			bustLicences();
		}
		expect((await entitlement(t.id)).state).toBe('active');
	});

	it('the app role cannot read licences and the auth role cannot delete them', async () => {
		await expect(appPool().sql`select id from licences`).rejects.toThrow(/permission denied/);
		await expect(authPool().sql`delete from licences`).rejects.toThrow(/permission denied/);
		await expect(
			sql()`insert into licences (scope, bound_tenant_id, licence_id, version, document)
				values ('instance', gen_random_uuid(), gen_random_uuid(), 1, 'x')`
		).rejects.toThrow(/licences_scope_ck|foreign key/);
	});

	it('caps active organisations by creation order on a self-hosted licence', async () => {
		const { instanceId } = await instanceKey();
		const [{ n }] = await sql()<{ n: number }[]>`select count(*)::int as n from tenants where status = 'active'`;
		await installLicence(signTest(testLicence(instanceId, { max_tenants: n + 1 })), null);
		const inside = await createTenant('cap');
		const beyond = await createTenant('cap');
		const all = await entitlements([inside.id, beyond.id]);
		expect(all.get(inside.id)?.state).toBe('active');
		expect(all.get(beyond.id)?.reasons).toEqual(['tenant_cap']);
		await setTenantStatus(inside.id, 'suspended', (await createUser()).id);
		expect((await entitlement(inside.id)).state).toBe('active');
		expect((await entitlement(beyond.id)).state).toBe('active');
		await expect(setTenantStatus(inside.id, 'active', (await createUser()).id)).rejects.toMatchObject({
			code: 'tenant_cap'
		});
		expect((await entitlement(beyond.id)).state).toBe('active');
		await installTestLicence();
	});
});

describe('licence screens', () => {
	it('shows status to settings managers and lets only the owner install on a self-hosted server', async () => {
		const t = await seeded('lic');
		const owner = await member(t, ['owner']);
		const hr = await member(t, ['hr_admin']);
		const page = (await (load as (e: unknown) => Promise<Record<string, unknown>>)({ locals: owner })) as {
			state: string;
			canInstall: boolean;
			requestCode: string;
			licence: { customer: string };
		};
		expect(page).toMatchObject({ state: 'active', canInstall: true, notice: null });
		expect(page.requestCode).toMatch(/^HRMSR1\./);
		const hrPage = (await (load as (e: unknown) => Promise<Record<string, unknown>>)({ locals: hr })) as {
			canInstall: boolean;
			requestCode: null;
		};
		expect(hrPage).toMatchObject({ canInstall: false, requestCode: null });

		const { instanceId } = await instanceKey();
		const doc = signTest(testLicence(instanceId, { customer: 'Owner Co' }));
		await expect(post(actions.install, hr, form({ licence: doc }))).rejects.toMatchObject({ status: 403 });
		await expect(post(actions.activate, hr, form({ code: 'x' }))).rejects.toMatchObject({ status: 403 });
		expect(await post(actions.install, owner, form({ licence: doc }))).toMatchObject({
			done: 'Licence for Owner Co (version 1) installed.'
		});
		const tenantDoc = testLicence(instanceId, { scope: 'tenant', tenant_id: t.id });
		delete tenantDoc.max_tenants;
		delete tenantDoc.host;
		expect(await post(actions.install, owner, form({ licence: signTest(tenantDoc) }))).toMatchObject({
			status: 400,
			data: { message: expect.stringContaining('platform admin installs it') }
		});
		const at = doc.length - 10;
		const tampered = `${doc.slice(0, at)}${doc[at] === 'A' ? 'B' : 'A'}${doc.slice(at + 1)}`;
		expect(await post(actions.install, owner, form({ licence: tampered }))).toMatchObject({
			status: 400
		});
		await installTestLicence();
	});

	it('on a host, tenant owners cannot install and each organisation needs its own licence', async () => {
		const { instanceId } = await instanceKey();
		const t = await seeded('host');
		const owner = await member(t, ['owner']);
		await installLicence(signTest(testLicence(instanceId, { host: true })), null);
		expect(await entitlement(t.id)).toMatchObject({ state: 'restricted', reasons: ['no_licence'], host: true });
		const page = (await (load as (e: unknown) => Promise<Record<string, unknown>>)({ locals: owner })) as Record<
			string,
			unknown
		>;
		expect(page).toMatchObject({ canInstall: false, requestCode: null, notice: expect.stringContaining('no licence') });
		const forTenant = testLicence(instanceId, { scope: 'tenant', tenant_id: t.id, customer: 'Tenant Co' });
		delete forTenant.max_tenants;
		delete forTenant.host;
		expect(await post(actions.install, owner, form({ licence: signTest(forTenant) }))).toMatchObject({ status: 403 });
		expect(await post(actions.activate, owner, form({ code: 'x' }))).toMatchObject({ status: 403 });

		const admin = {
			user: { userId: (await createUser()).id, isPlatformAdmin: true, totpEnabled: true },
			requestId: 'r'
		};
		const file = new FormData();
		file.append('file', new File([signTest(forTenant)], 'tenant.lic'));
		expect(await post(platformActions.licence, admin, file)).toMatchObject({
			licenceDone: 'Licence for Tenant Co (version 1, one organisation) installed.'
		});
		expect(await entitlement(t.id)).toMatchObject({ state: 'active', host: true });
		expect((await entitlement(t.id)).licence?.customer).toBe('Tenant Co');
		const listing = (await (platformLoad as (e: unknown) => Promise<{ tenants: { id: string; licence: unknown }[] }>)({
			locals: admin
		})) as { tenants: { id: string; licence: { state: string } | null }[] };
		expect(listing.tenants.find((r) => r.id === t.id)?.licence?.state).toBe('active');
		await expect(
			post(platformActions.licence, { user: { isPlatformAdmin: true, totpEnabled: false } }, file)
		).rejects.toMatchObject({
			status: 404
		});
		await installTestLicence();
	});
});

describe('licence banner', () => {
	it('warns settings managers in grace, not staff, and marks sandbox servers for everyone', async () => {
		const { instanceId } = await instanceKey();
		const t = await seeded('banner');
		const owner = await member(t, ['owner']);
		const staff = await member(t, ['employee']);
		const banner = async (locals: unknown) =>
			(
				(await (layoutLoad as (e: unknown) => Promise<unknown>)({ locals, url: new URL('http://x/t/s') })) as {
					licence: unknown;
				}
			).licence;
		expect(await banner(owner)).toEqual({ notice: null, sandbox: false, refused: null });
		const DAY = 86_400_000;
		const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();
		await sql()`update licences set removed_at = now() where removed_at is null`;
		await installLicence(
			signTest(testLicence(instanceId, { issued_at: ago(30), starts_at: ago(30), expires_at: ago(3) })),
			null
		);
		expect(await banner(owner)).toEqual({
			notice: expect.stringMatching(/^The licence expired on .+\. Changes stop on .+\.$/),
			sandbox: false,
			refused: null
		});
		expect(await banner(staff)).toEqual({ notice: null, sandbox: false, refused: null });
		await installLicence(signTest(testLicence(instanceId, { kind: 'sandbox' })), null);
		expect(await banner(staff)).toEqual({ notice: null, sandbox: true, refused: null });
		await installTestLicence();
	});
});

describe('restricted writes', () => {
	it('refuses tenant writes except reviewed ones and tells forms, enhanced forms and fetches in their own way', async () => {
		const t = await seeded('ro');
		const url = (path: string) => new URL(`http://x/t/${t.slug}/${path}`);
		const blocks = (route: string, path: string) => licenceBlocks(t.id, `/t/[slug]/${route}`, url(path));
		expect(await blocks('leave', 'leave?/apply')).toBe(false);
		await whileRestricted(async () => {
			expect(await entitlement(t.id)).toMatchObject({ state: 'restricted' });
			expect(await blocks('leave', 'leave?/apply')).toBe(true);
			expect(await blocks('notifications', 'notifications?/readAll')).toBe(false);
			expect(await blocks('notifications', 'notifications?/remove&/readAll')).toBe(true);
			expect(await blocks('settings/licence', 'settings/licence?/install')).toBe(false);
			expect(await blocks('settings/licence', 'settings/licence?/activate')).toBe(false);
			expect(await blocks('settings/licence', 'settings/licence?/other')).toBe(true);
			expect(await licenceBlocks(t.id, null, url('nowhere'))).toBe(true);
			await expect(assertWritable(t.id)).rejects.toMatchObject({ status: 402, message: LICENCE_BLOCKED });

			const event = (headers: Record<string, string>) => ({
				request: new Request(url('leave?/apply'), { method: 'POST', headers }),
				url: url('leave?/apply')
			});
			const enhanced = licenceRefusal(event({ 'x-sveltekit-action': 'true', accept: 'application/json' }) as never);
			const body = await enhanced.json();
			expect([enhanced.status, body.type, body.status, JSON.parse(body.data)]).toEqual([
				402,
				'failure',
				402,
				[{ message: 1 }, LICENCE_BLOCKED]
			]);
			const fetched = licenceRefusal(event({ accept: '*/*' }) as never);
			expect([fetched.status, await fetched.json()]).toEqual([402, { message: LICENCE_BLOCKED }]);
			expect(() => licenceRefusal(event({ accept: 'text/html' }) as never)).toThrow(
				expect.objectContaining({ status: 303, location: `/t/${t.slug}/leave?licence=refused` })
			);
			const owner = await member(t, ['owner']);
			const refused = async (path: string) =>
				(
					await (layoutLoad as (e: unknown) => Promise<{ licence: { refused: string | null } }>)({
						locals: owner,
						url: url(path)
					})
				).licence.refused;
			expect(await refused('leave?licence=refused')).toBe(LICENCE_BLOCKED);
			expect(await refused('leave')).toBeNull();
		});
		expect(await assertWritable(t.id)).toBeUndefined();
	});
});

describe('test hooks without the preload', () => {
	const env = { ...process.env, TEST_MODE: '1', NODE_ENV: 'development' };
	it('TEST_MODE stays off and seed refuses when the test keys are not loaded', async () => {
		const probe = await exec(
			'node',
			[
				'--import',
				'tsx',
				'-e',
				"import('./src/lib/server/config.ts').then((m) => console.log(JSON.stringify({ t: m.config().TEST_MODE, a: m.config().AI_FAKE })))"
			],
			{ env }
		);
		expect(JSON.parse(probe.stdout)).toEqual({ t: false, a: false });
		const seed = await exec('node', ['--import', 'tsx', 'src/cli.ts', 'seed'], { env }).catch((e) => e);
		expect(seed.code).toBe(1);
		expect(`${seed.stdout}${seed.stderr}`).toContain('seed needs the test licence keys');
		const withKeys = await exec(
			'node',
			[
				'--import',
				'./tests/licence-test-preload.mjs',
				'--import',
				'tsx',
				'-e',
				"import('./src/lib/server/config.ts').then((m) => console.log(m.config().TEST_MODE))"
			],
			{ env }
		);
		expect(withKeys.stdout.trim()).toBe('true');
	});
});
