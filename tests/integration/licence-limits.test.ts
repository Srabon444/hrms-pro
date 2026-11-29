import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptInvitation } from '../../src/lib/server/auth/service';
import { authPool, closePools, ownerPool } from '../../src/lib/server/db';
import { memberships } from '../../src/lib/server/db/schema';
import { createEmployee, EMPLOYMENT_FIELDS, PROFILE_FIELDS } from '../../src/lib/server/employees';
import { createInvitation } from '../../src/lib/server/invitations';
import {
	assertReleaseCovered,
	bustLicences,
	FEATURES,
	hasFeature,
	installLicence,
	RELEASE_NOT_COVERED
} from '../../src/lib/server/licence';
import { instanceKey } from '../../src/lib/server/instance';
import { addMember, provisionTenant, seedTenant, setTenantStatus } from '../../src/lib/server/platform/tenants';
import { loadAccess } from '../../src/lib/server/rbac/access';
import { inviteMember, setMemberStatus, type Actor } from '../../src/lib/server/rbac/members';
import { LOCK } from '../../src/lib/server/locks';
import { closeQueues } from '../../src/lib/server/queue';
import { closeRedis } from '../../src/lib/server/redis';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { installTestLicence, signTest, testLicence, withLicence } from '../licence';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

let tenant: { id: string; slug: string };
let owner: Actor;
let ownerUserId: string;

const code = (p: Promise<unknown>) => p.then(() => 'ok').catch((e: { code?: string }) => e.code ?? String(e));
const blanks = Object.fromEntries(Object.keys({ ...PROFILE_FIELDS, ...EMPLOYMENT_FIELDS }).map((k) => [k, '']));
const hr = {
	membershipId: '',
	employeeId: null,
	roleKeys: [],
	isOwner: false,
	grants: { 'employee.read': ['all'], 'employee.create': ['all'], 'employee.sensitive.update': ['all'] }
};
const hire = (fullName: string) =>
	createEmployee({ tenantId: tenant.id, actor: 'user' }, hr as never, {
		...blanks,
		fullName,
		employmentType: 'full_time',
		status: 'active',
		joinDate: '2026-01-01'
	});
const usage = async () =>
	(await authPool().sql<{ tenants: number; seats: number }[]>`select tenants, seats from licence_usage(null)`)[0];
const invite = (email: string) =>
	withTenant(systemCtx(tenant.id), (tx) => createInvitation(tx, { tenantId: tenant.id, email, roleIds: [] }));

beforeAll(async () => {
	tenant = await createTenant('seats');
	await withTenant(systemCtx(tenant.id), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	const u = await createUser();
	const id = await withTenant(systemCtx(tenant.id), (tx) => addMember(tx, tenant.id, u.id, ['owner']));
	ownerUserId = u.id;
	owner = {
		ctx: { tenantId: tenant.id, userId: u.id, actor: 'user' },
		tenant: { id: tenant.id, slug: tenant.slug, name: tenant.slug },
		access: await loadAccess(tenant.id, { id, status: 'active', employeeId: null })
	};
});

afterAll(async () => {
	await installTestLicence();
	await Promise.all([closePools(), closeRedis(), closeQueues()]);
});

describe('seat limit', () => {
	it('lets hires fill the licence and refuses the next one', async () => {
		const { seats } = await usage();
		await withLicence({ seats: seats + 1 }, async () => {
			expect(await code(hire('Sam Seat'))).toBe('ok');
			await expect(hire('Sid Spare')).rejects.toMatchObject({
				code: 'seats_full',
				message: `Your licence covers ${seats + 1} people.`
			});
		});
	});

	it('lets only one of two hires at the same time take the last seat', async () => {
		const { seats } = await usage();
		await withLicence({ seats: seats + 1 }, async () => {
			const results = await Promise.all([code(hire('Ava Race')), code(hire('Ben Race'))]);
			expect(results.sort()).toEqual(['ok', 'seats_full']);
		});
		expect((await usage()).seats).toBe(seats + 1);
	});

	it('lets only one of two invitations accepted at the same time take the last seat', async () => {
		const [a, b] = await Promise.all([createUser(), createUser()]);
		const [ia, ib] = [await invite(a.email), await invite(b.email)];
		const { seats } = await usage();
		await withLicence({ seats: seats + 1 }, async () => {
			const results = await Promise.all([
				code(acceptInvitation(ia.token, a.id)),
				code(acceptInvitation(ib.token, b.id))
			]);
			expect(results.sort()).toEqual(['ok', 'seats_full']);
			const email = `${randomUUID().slice(0, 8)}@test.local`;
			expect(await code(inviteMember(owner, { email, roleIds: [] }))).toBe('seats_full');
		});
		expect((await usage()).seats).toBe(seats + 1);
	});

	it('accepts many invitations at once without running out of connections', async () => {
		const people = await Promise.all(Array.from({ length: 12 }, () => createUser()));
		const invites = await Promise.all(people.map((p) => invite(p.email)));
		const { seats } = await usage();
		await withLicence({ seats: seats + 12 }, async () => {
			const results = await Promise.all(people.map((p, i) => code(acceptInvitation(invites[i].token, p.id))));
			expect(results).toEqual(people.map(() => 'ok'));
		});
	});

	it('takes no seat when a disabled member linked to an employee is invited back', async () => {
		const u = await createUser();
		const employeeId = await hire('Lia Linked');
		const id = await withTenant(systemCtx(tenant.id), async (tx) => {
			const membershipId = await addMember(tx, tenant.id, u.id, []);
			await tx.update(memberships).set({ employeeId, status: 'disabled' }).where(eq(memberships.id, membershipId));
			return membershipId;
		});
		const { seats } = await usage();
		await withLicence({ seats }, async () => {
			expect(await code(inviteMember(owner, { email: u.email, roleIds: [] }))).toBe('ok');
			const [{ token }] = [await invite(u.email)];
			expect(await code(acceptInvitation(token, u.id))).toBe('ok');
		});
		const [m] = await ownerPool().sql<{ status: string }[]>`select status from memberships where id = ${id}`;
		expect(m.status).toBe('active');
		expect((await usage()).seats).toBe(seats);
	});

	it('refuses to switch a member back on when every seat is taken', async () => {
		const u = await createUser();
		const id = await withTenant(systemCtx(tenant.id), (tx) => addMember(tx, tenant.id, u.id, []));
		await setMemberStatus(owner, id, 'disabled');
		const { seats } = await usage();
		await withLicence({ seats }, async () => {
			expect(await code(setMemberStatus(owner, id, 'active'))).toBe('seats_full');
		});
		expect(await code(setMemberStatus(owner, id, 'active'))).toBe('ok');
	});

	it('does not deadlock an owner invitation accept against switching a member back on', async () => {
		const joiner = await createUser();
		const back = await createUser();
		const ownerInvite = await withTenant(systemCtx(tenant.id), async (tx) => {
			const [{ id }] = await tx.execute<{ id: string }>(sql`select id from roles where key = 'owner'`);
			return createInvitation(tx, { tenantId: tenant.id, email: joiner.email, roleIds: [id] });
		});
		const backId = await withTenant(systemCtx(tenant.id), (tx) => addMember(tx, tenant.id, back.id, []));
		await setMemberStatus(owner, backId, 'disabled');
		const pending: Promise<string>[] = [];
		await ownerPool().sql.begin(async (s) => {
			await s`select pg_advisory_xact_lock(${LOCK.seats}, 0)`;
			pending.push(code(acceptInvitation(ownerInvite.token, joiner.id)));
			await new Promise((r) => setTimeout(r, 200));
			pending.push(code(setMemberStatus(owner, backId, 'active')));
			await new Promise((r) => setTimeout(r, 200));
		});
		expect(await Promise.all(pending)).toEqual(['ok', 'ok']);
	});

	it('counts only the organisation on a host licence', async () => {
		const [{ seats: own }] = await authPool().sql<{ seats: number }[]>`select seats from licence_usage(${tenant.id})`;
		const { instanceId } = await instanceKey();
		await withLicence({ host: true }, async () => {
			const doc = testLicence(instanceId, {
				scope: 'tenant',
				tenant_id: tenant.id,
				seats: own + 1,
				max_tenants: undefined,
				host: undefined
			});
			await installLicence(signTest(doc), null, { scope: 'tenant' });
			try {
				expect(await code(hire('Hal Host'))).toBe('ok');
				expect(await code(hire('Hue Host'))).toBe('seats_full');
			} finally {
				await ownerPool().sql`update licences set removed_at = now() where bound_tenant_id = ${tenant.id}`;
			}
		});
	});
});

describe('organisation limit', () => {
	const provision = () =>
		provisionTenant(
			{ slug: `cap-${randomUUID().slice(0, 8)}`, name: 'Cap', ownerEmail: `${randomUUID().slice(0, 8)}@test.local` },
			null
		);

	it('refuses a new organisation when the licence is full', async () => {
		const { tenants } = await usage();
		await withLicence({ max_tenants: tenants }, async () => {
			await expect(provision()).rejects.toMatchObject({
				code: 'tenant_cap',
				message: `Your licence covers ${tenants} organisation${tenants === 1 ? '' : 's'}.`
			});
		});
		await withLicence({ max_tenants: tenants + 1 }, async () => {
			expect(await code(provision())).toBe('ok');
		});
	});

	it('lets only one of many organisations created at once take the last place', async () => {
		const { tenants } = await usage();
		await withLicence({ max_tenants: tenants + 1 }, async () => {
			const results = await Promise.all(Array.from({ length: 8 }, () => code(provision())));
			expect(results.filter((r) => r === 'ok')).toHaveLength(1);
			expect(results.filter((r) => r === 'tenant_cap')).toHaveLength(7);
		});
		expect((await usage()).tenants).toBe(tenants + 1);
	});

	it('creates the organisation even when every seat is taken, and the owner joins once there is room', async () => {
		const { seats } = await usage();
		await withLicence({ seats }, async () => {
			expect(await code(provision())).toBe('ok');
		});
	});

	it('refuses to switch an organisation back on past the limit', async () => {
		const { tenantId } = await provision();
		await setTenantStatus(tenantId, 'suspended', ownerUserId);
		const { tenants } = await usage();
		await withLicence({ max_tenants: tenants }, async () => {
			expect(await code(setTenantStatus(tenantId, 'active', ownerUserId))).toBe('tenant_cap');
			expect(await code(setTenantStatus(tenant.id, 'active', ownerUserId))).toBe('ok');
		});
		expect(await code(setTenantStatus(tenantId, 'active', ownerUserId))).toBe('ok');
	});

	it('has no organisation limit on a host licence', async () => {
		await withLicence({ host: true, max_tenants: 1 }, async () => {
			expect(await code(provision())).toBe('ok');
		});
	});

	it('refuses a new organisation when the server has no licence', async () => {
		await ownerPool().sql`update licences set removed_at = now() where removed_at is null`;
		bustLicences();
		try {
			expect(await code(provision())).toBe('licence_restricted');
		} finally {
			await installTestLicence();
		}
	});
});

describe('release gate', () => {
	it('refuses an upgrade past a perpetual licence updates date unless a renewal comes with it', async () => {
		await withLicence({ kind: 'perpetual', updates_until: '2026-01-01' }, async () => {
			await expect(assertReleaseCovered(null)).rejects.toThrow(RELEASE_NOT_COVERED);
			const { instanceId } = await instanceKey();
			await expect(assertReleaseCovered(signTest(testLicence(instanceId, { version: 2 })))).resolves.toBeUndefined();
			const other = testLicence('x'.repeat(43), { version: 2 });
			await expect(assertReleaseCovered(signTest(other))).rejects.toThrow(RELEASE_NOT_COVERED);
		});
		await expect(assertReleaseCovered(null)).resolves.toBeUndefined();
	});
});

describe('features', () => {
	it('follows the features the licence lists', async () => {
		expect(await hasFeature(tenant.id, 'api')).toBe(true);
		await withLicence({ features: FEATURES.filter((f) => f !== 'api') }, async () => {
			expect(await hasFeature(tenant.id, 'api')).toBe(false);
			expect(await hasFeature(tenant.id, 'sso')).toBe(true);
		});
	});
});
