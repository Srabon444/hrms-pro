import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePools, ownerPool } from '../../src/lib/server/db';
import { hasFeature, licensedModules, pathsOpen } from '../../src/lib/server/licence';
import { addMember, seedTenant } from '../../src/lib/server/platform/tenants';
import { closeQueues } from '../../src/lib/server/queue';
import { can, loadAccess } from '../../src/lib/server/rbac/access';
import { closeRedis } from '../../src/lib/server/redis';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

let tenant: { id: string };
let ownerId: string;
const access = () => loadAccess(tenant.id, { id: ownerId, status: 'active', employeeId: null });

beforeAll(async () => {
	tenant = await createTenant('unverified');
	await withTenant(systemCtx(tenant.id), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	const u = await createUser();
	ownerId = await withTenant(systemCtx(tenant.id), (tx) => addMember(tx, tenant.id, u.id, ['owner']));
});

afterAll(() => Promise.all([closePools(), closeRedis(), closeQueues()]));

describe('an installation whose identity does not match its key', () => {
	it('keeps only core grants and opens no suite, module or feature', async () => {
		const [original] = await ownerPool().sql<{ private_key: string }[]>`select private_key from instance`;
		await ownerPool().sql`update instance set private_key = 'k1:bad:bad:bad'`;
		try {
			const a = await access();
			expect(can(a, 'employee.update')).toBe(true);
			expect(can(a, 'payroll.run')).toBe(false);
			expect(await hasFeature(tenant.id, 'api')).toBe(false);
			expect(await licensedModules(tenant.id)).toEqual([]);
			expect((await pathsOpen(tenant.id, true))('payslips')).toBe(false);
		} finally {
			await ownerPool().sql`update instance set private_key = ${original.private_key}`;
		}
		expect(can(await access(), 'payroll.run')).toBe(true);
	});
});
