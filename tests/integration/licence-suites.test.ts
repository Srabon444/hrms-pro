import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePools, ownerPool } from '../../src/lib/server/db';
import { roles } from '../../src/lib/server/db/schema';
import { instanceKey } from '../../src/lib/server/instance';
import { installLicence, pathsOpen } from '../../src/lib/server/licence';
import { modulesInPlan, modulesOn, saveModules } from '../../src/lib/server/modules';
import { addMember, seedTenant } from '../../src/lib/server/platform/tenants';
import { closeQueues } from '../../src/lib/server/queue';
import { activeAccessOf, can, loadAccess } from '../../src/lib/server/rbac/access';
import { setMemberRoles } from '../../src/lib/server/rbac/members';
import { closeRedis } from '../../src/lib/server/redis';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { installTestLicence, signTest, testLicence, withLicence } from '../licence';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

let tenant: { id: string; slug: string };
let ownerId: string;
let ownerUserId: string;
const sys = () => systemCtx(tenant.id);
const access = () => loadAccess(tenant.id, { id: ownerId, status: 'active', employeeId: null });

beforeAll(async () => {
	tenant = await createTenant('suites');
	await withTenant(sys(), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	const u = await createUser();
	ownerUserId = u.id;
	ownerId = await withTenant(sys(), (tx) => addMember(tx, tenant.id, u.id, ['owner']));
});

afterAll(async () => {
	await installTestLicence();
	await Promise.all([closePools(), closeRedis(), closeQueues()]);
});

describe('licensed suites', () => {
	it('drops grants of suites the licence leaves out and keeps core ones', async () => {
		await withLicence({ suites: ['payroll'] }, async () => {
			const a = await access();
			expect(can(a, 'payroll.run')).toBe(true);
			expect(can(a, 'employee.update')).toBe(true);
			expect(can(a, 'asset.read')).toBe(false);
			expect(can(a, 'expense.approve')).toBe(false);
			const [listed] = await withTenant(sys(), (tx) => activeAccessOf(tx, [ownerId]));
			expect(can(listed, 'asset.manage')).toBe(false);
			expect(can(listed, 'payroll.approve')).toBe(true);
		});
		expect(can(await access(), 'asset.manage')).toBe(true);
	});

	it('lets the owner hand out roles that carry grants of suites the licence leaves out', async () => {
		const u = await createUser();
		const staff = await withTenant(sys(), (tx) => addMember(tx, tenant.id, u.id, ['employee']));
		const ids = Object.fromEntries(
			(await withTenant(sys(), (tx) => tx.select({ id: roles.id, key: roles.key }).from(roles))).map((r) => [
				r.key,
				r.id
			])
		);
		await withLicence({ suites: ['payroll'] }, async () => {
			const actor = {
				ctx: { tenantId: tenant.id, userId: ownerUserId, actor: 'user' as const },
				tenant: { id: tenant.id, slug: tenant.slug, name: tenant.slug },
				access: await access()
			};
			await setMemberRoles(actor, staff, [ids.employee, ids.hr_admin]);
			const [held] = await withTenant(sys(), (tx) => activeAccessOf(tx, [staff]));
			expect(held.roleKeys).toContain('hr_admin');
			expect(can(held, 'asset.manage')).toBe(false);
			await setMemberRoles(actor, staff, [ids.employee]);
		});
	});

	it('opens suite pages only when the licence covers the suite', async () => {
		await withLicence({ suites: ['payroll'] }, async () => {
			const open = await pathsOpen(tenant.id, true);
			expect(open('payslips/abc/pdf')).toBe(true);
			expect(open('settings/tax')).toBe(true);
			expect(open('employees')).toBe(true);
			expect(open('assets')).toBe(false);
			expect(open('settings/helpdesk')).toBe(false);
		});
		expect((await pathsOpen(tenant.id, false))('assets')).toBe(true);
	});

	it('keeps reads and reports of a suite an earlier version of the licence had', async () => {
		const { instanceId } = await instanceKey();
		const id = randomUUID();
		await installLicence(signTest(testLicence(instanceId, { id, suites: ['payroll', 'assets', 'expenses'] })), null);
		await installLicence(signTest(testLicence(instanceId, { id, version: 2, suites: ['payroll'] })), null);
		try {
			const a = await access();
			expect(can(a, 'asset.read')).toBe(true);
			expect(can(a, 'asset.manage')).toBe(false);
			expect(can(a, 'report.expense')).toBe(true);
			expect(can(a, 'expense.approve')).toBe(false);
			expect(can(a, 'recruitment.read')).toBe(false);
			expect((await pathsOpen(tenant.id, true))('assets/x')).toBe(true);
			expect((await pathsOpen(tenant.id, false))('assets/x')).toBe(false);
			expect((await pathsOpen(tenant.id, true))('recruitment')).toBe(false);
		} finally {
			await installTestLicence();
		}
	});
});

describe('licensed modules', () => {
	const stored = async () =>
		(
			await ownerPool().sql<{ on: string[]; off: string[] }[]>`
				select modules_enabled as on, modules_disabled as off from tenant_settings where tenant_id = ${tenant.id}`
		)[0];

	it('turns off modules outside the licence and keeps their stored choice', async () => {
		await saveModules({ tenantId: tenant.id, actor: 'system' }, ['directory', 'chat', 'travel']);
		const before = await stored();
		await withLicence({ modules: ['chat', 'travel', 'calendar'] }, async () => {
			const on = await withTenant(sys(), modulesOn);
			expect(on.has('chat')).toBe(true);
			expect(on.has('travel')).toBe(true);
			expect(on.has('directory')).toBe(false);
			expect(await withTenant(sys(), modulesInPlan)).toEqual(['calendar', 'chat', 'travel']);
			await saveModules({ tenantId: tenant.id, actor: 'system' }, ['chat', 'calendar', 'kiosk']);
			const after = await withTenant(sys(), modulesOn);
			expect([...after].sort()).toEqual(['calendar', 'chat']);
		});
		const now = await stored();
		expect(now.off).not.toContain('directory');
		expect(now.off).not.toContain('calendar');
		expect(now.on).toEqual(before.on.filter((m) => m !== 'travel'));
		const on = await withTenant(sys(), modulesOn);
		expect(on.has('directory')).toBe(true);
		expect(on.has('kiosk')).toBe(false);
	});
});
