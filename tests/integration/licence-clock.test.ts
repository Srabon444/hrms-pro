import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { authPool, closePools, ownerPool } from '../../src/lib/server/db';
import { instanceKey } from '../../src/lib/server/instance';
import {
	bustLicences,
	checkSeatOverage,
	entitlement,
	installLicence,
	licenceNotice,
	raiseClock
} from '../../src/lib/server/licence';
import { addMember, seedTenant, setTenantStatus } from '../../src/lib/server/platform/tenants';
import { closeQueues } from '../../src/lib/server/queue';
import { closeRedis } from '../../src/lib/server/redis';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { installTestLicence, signTest, testLicence, withLicence } from '../licence';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

const HOUR = 3_600_000;
let tenant: { id: string; slug: string };
let saved: { hw: Date | null; raised: Date | null };
const clock = async () => {
	const [r] = await ownerPool().sql<{ hw: string | null; raised: string | null }[]>`
		select time_high_water as hw, raised_at as raised from instance`;
	return { hw: r.hw ? new Date(r.hw) : null, raised: r.raised ? new Date(r.raised) : null };
};
const setClock = (hw: string, raised: string) =>
	ownerPool().sql.unsafe(`update instance set time_high_water = now() + ${hw}, raised_at = now() + ${raised}`);
const fresh = async () => {
	bustLicences();
	return entitlement(tenant.id);
};
const over = async () =>
	(
		await ownerPool().sql<
			{ since: Date | null }[]
		>`select seats_over_since as since from tenants where id = ${tenant.id}`
	)[0].since;

beforeAll(async () => {
	tenant = await createTenant('clock');
	await withTenant(systemCtx(tenant.id), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	for (const u of [await createUser(), await createUser()])
		await withTenant(systemCtx(tenant.id), (tx) => addMember(tx, tenant.id, u.id, ['owner']));
	saved = await clock();
});

afterAll(async () => {
	await ownerPool()
		.sql`update instance set time_high_water = ${saved.hw?.toISOString() ?? null}, raised_at = ${saved.raised?.toISOString() ?? null}`;
	await installTestLicence();
	await Promise.all([closePools(), closeRedis(), closeQueues()]);
});

describe('clock high water', () => {
	it('moves up at most two hours per call, at most once every 50 minutes, and never down', async () => {
		await setClock(`interval '-5 hours'`, `interval '-1 hour'`);
		const before = (await clock()).hw!.getTime();
		await raiseClock();
		const raised = (await clock()).hw!.getTime();
		expect(raised - before).toBe(2 * HOUR);
		await raiseClock();
		expect((await clock()).hw!.getTime()).toBe(raised);
		await setClock(`interval '1 hour'`, `interval '2 hours'`);
		const back = await clock();
		await raiseClock();
		const after = await clock();
		expect(after.hw!.getTime()).toBe(back.hw!.getTime());
		expect(after.raised!.getTime()).toBeLessThan(back.raised!.getTime());
	});

	it('moves only once when a caller that started earlier raises after a later one', async () => {
		await setClock(`interval '-5 hours'`, `interval '-1 hour'`);
		const before = (await clock()).hw!.getTime();
		await authPool().sql.begin(async (early) => {
			await early`select now()`;
			await raiseClock();
			await early`select raise_time_high_water()`;
		});
		expect((await clock()).hw!.getTime() - before).toBe(2 * HOUR);
	});

	it('restricts when the clock runs well behind the high water, until a signed clock reset', async () => {
		await setClock(`interval '5 days'`, `interval '0 hours'`);
		const behind = await fresh();
		expect(behind).toMatchObject({ state: 'restricted', reasons: ['clock'] });
		expect(licenceNotice(behind)).toContain(behind.floor!.toISOString());
		const { instanceId } = await instanceKey();
		const reset = new Date(Date.now() - 25 * HOUR).toISOString();
		const id = randomUUID();
		await installLicence(signTest(testLicence(instanceId, { id, clock_reset_at: reset })), null);
		expect((await fresh()).state).toBe('restricted');
		await installLicence(signTest(testLicence(instanceId, { id, version: 2, clock_reset_at: reset })), null);
		expect((await clock()).hw!.toISOString()).toBe(reset);
		expect((await fresh()).state).toBe('active');
	});

	it('refuses a clock reset on a tenant licence or later than the issue time', async () => {
		const { instanceId } = await instanceKey();
		const at = new Date(Date.now() - HOUR).toISOString();
		const tenantScope = testLicence(instanceId, {
			scope: 'tenant',
			tenant_id: tenant.id,
			max_tenants: undefined,
			host: undefined,
			clock_reset_at: at
		});
		expect(() => signTest(tenantScope)).toThrow(/only for instance licences/);
		const late = testLicence(instanceId, { clock_reset_at: new Date(Date.now() + HOUR).toISOString() });
		expect(() => signTest(late)).toThrow(/cannot be later than issued_at/);
	});
});

describe('seats over the licence', () => {
	const mine = [{ id: '', slug: '', restricted: false }];

	it('starts 14 days of grace when more people are active than the licence covers, and clears it', async () => {
		mine[0] = { id: tenant.id, slug: tenant.slug, restricted: false };
		await withLicence({ seats: 1 }, async () => {
			await checkSeatOverage(mine);
			const since = await over();
			expect(since).not.toBeNull();
			expect(await fresh()).toMatchObject({ state: 'grace', reasons: ['seats'] });
			await checkSeatOverage(mine);
			expect(await over()).toEqual(since);
			await ownerPool().sql`update tenants set seats_over_since = now() - interval '20 days' where id = ${tenant.id}`;
			expect(await fresh()).toMatchObject({ state: 'active', reasons: ['seats'] });
		});
		expect(await over()).toBeNull();
		expect(await fresh()).toMatchObject({ state: 'active', reasons: [] });
	});

	it('drops the flag on suspension and checks again on reactivation', async () => {
		const admin = await createUser();
		await withLicence({ seats: 1 }, async () => {
			await checkSeatOverage(mine);
			expect(await over()).not.toBeNull();
			await setTenantStatus(tenant.id, 'suspended', admin.id);
			expect(await over()).toBeNull();
			await setTenantStatus(tenant.id, 'active', admin.id);
			expect(await over()).not.toBeNull();
		});
		expect(await over()).toBeNull();
	});
});
