import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODULE_IDS, MODULES } from '../../src/lib/modules';
import { attritionPage, scoreTenant } from '../../src/lib/server/analytics';
import { withTestNow } from '../../src/lib/server/clock';
import { closePools, ownerPool } from '../../src/lib/server/db';
import {
	attendanceDays,
	attritionScores,
	auditLog,
	candidateStageHistory,
	candidates,
	departments,
	employeeHistory,
	employees,
	jobOpenings,
	memberships,
	pipelineStages,
	resignations,
	reviewCycles,
	reviews,
	salaryChanges
} from '../../src/lib/server/db/schema';
import { createEmployee, EMPLOYMENT_FIELDS, PROFILE_FIELDS } from '../../src/lib/server/employees';
import { saveModules } from '../../src/lib/server/modules';
import { addMember, seedTenant } from '../../src/lib/server/platform/tenants';
import { loadAccess, userCtx, type requireMember } from '../../src/lib/server/rbac/access';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

type Member = ReturnType<typeof requireMember>;
type Tenant = { id: string; slug: string };
let tenant: Tenant;
let other: Tenant;
const ids: Record<string, string> = {};
const dept: Record<string, string> = {};
const who: Record<string, Member> = {};
const sys = (t = tenant) => systemCtx(t.id);
const sal = (t = tenant) => ({ ...sys(t), salaryAll: true });
const at = <T>(day: string, fn: () => Promise<T>) => withTestNow(`${day}T06:00:00Z`, fn);
const code = (p: Promise<unknown>) =>
	p.then(() => 'ok').catch((e: { code?: string; status?: number }) => e.code ?? String(e));
const blanks = Object.fromEntries(Object.keys({ ...PROFILE_FIELDS, ...EMPLOYMENT_FIELDS }).map((k) => [k, '']));
const creator = {
	membershipId: '',
	employeeId: null,
	grants: { 'employee.read': ['all'], 'employee.create': ['all'], 'employee.update': ['all'] },
	roleKeys: [],
	isOwner: false
};
const hire = (t: Tenant, fullName: string, joinDate: string) =>
	createEmployee({ tenantId: t.id, actor: 'user' }, creator as never, {
		...blanks,
		fullName,
		employmentType: 'full_time',
		status: 'active',
		joinDate
	});
const turnOn = (t: Tenant) => saveModules(sys(t), [...MODULE_IDS.filter((id) => MODULES[id].on), 'analytics']);

async function member(key: string, roleKeys: string[], employeeId: string | null, t = tenant) {
	const u = await createUser();
	const id = await withTenant(sys(t), async (tx) => {
		const membershipId = await addMember(tx, t.id, u.id, roleKeys);
		await tx.update(memberships).set({ employeeId }).where(eq(memberships.id, membershipId));
		return membershipId;
	});
	who[key] = {
		user: { userId: u.id },
		tenant: { id: t.id, slug: t.slug, name: t.slug },
		access: await loadAccess(t.id, { id, status: 'active', employeeId })
	} as unknown as Member;
}

const scores = (t = tenant) =>
	withTenant(sal(t), async (tx) =>
		Object.fromEntries(
			(await tx.select().from(attritionScores)).map((r) => [r.employeeId, { score: r.score, factors: r.factors }])
		)
	);

beforeAll(async () => {
	tenant = await createTenant('attr');
	other = await createTenant('attr2');
	await withTenant(sys(), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	await withTenant(sys(other), (tx) => seedTenant(tx, other.id, TEST_LOCALE));
	ids.mgr = await hire(tenant, 'Mina Manager', '2020-01-01');
	ids.risky = await hire(tenant, 'Rafi Risk', '2026-06-01');
	ids.steady = await hire(tenant, 'Sara Steady', '2020-01-01');
	ids.old = await hire(tenant, 'Omar Old', '2020-01-01');
	ids.gone = await hire(tenant, 'Gina Gone', '2020-01-01');
	ids.soon = await hire(tenant, 'Sami Soon', '2027-01-01');
	ids.far = await hire(other, 'Farah Far', '2026-09-01');
	await member('hr', ['owner'], null);
	await member('hra', ['hr_admin'], null);
	await member('emp', ['employee'], ids.risky);
	const by = who.hr.user.userId;
	await withTenant(sal(), async (tx) => {
		for (const name of ['Engineering', 'Operations']) {
			const [d] = await tx.insert(departments).values({ tenantId: tenant.id, name }).returning();
			dept[name] = d.id;
		}
		const eng = { departmentId: dept.Engineering, managerId: ids.mgr };
		await tx.update(employees).set({ departmentId: dept.Engineering }).where(eq(employees.id, ids.mgr));
		for (const k of ['risky', 'steady']) await tx.update(employees).set(eng).where(eq(employees.id, ids[k]));
		for (const k of ['old', 'soon'])
			await tx.update(employees).set({ departmentId: dept.Operations }).where(eq(employees.id, ids[k]));
		await tx
			.update(employees)
			.set({ departmentId: dept.Engineering, status: 'exited', exitDate: '2026-05-01' })
			.where(eq(employees.id, ids.gone));
		await tx.insert(salaryChanges).values({
			tenantId: tenant.id,
			employeeId: ids.steady,
			effectiveFrom: '2026-06-01',
			reason: 'Raise',
			status: 'approved',
			lines: [],
			gross: 1000,
			requestedByUserId: by
		});
		await tx.insert(salaryChanges).values({
			tenantId: tenant.id,
			employeeId: ids.old,
			effectiveFrom: '2026-10-01',
			reason: 'Raise',
			status: 'pending',
			lines: [],
			gross: 1000,
			requestedByUserId: by
		});
		const cycle = async (name: string, periodStart: string, periodEnd: string, status: string) =>
			(
				await tx.insert(reviewCycles).values({ tenantId: tenant.id, name, periodStart, periodEnd, status }).returning()
			)[0].id;
		await cycle('2025 H1', '2025-01-01', '2025-06-30', 'closed');
		const h2 = await cycle('2025 H2', '2025-07-01', '2025-12-31', 'closed');
		const now = await cycle('2026 H2', '2026-06-01', '2026-11-30', 'open');
		const done = (score: number) => {
			const on = new Date();
			return { stage: 'done', score, selfSubmittedAt: on, managerSubmittedAt: on, finalisedAt: on };
		};
		await tx.insert(reviews).values([
			{ tenantId: tenant.id, cycleId: h2, employeeId: ids.steady, ...done(400) },
			{ tenantId: tenant.id, cycleId: now, employeeId: ids.risky, ...done(250) },
			{ tenantId: tenant.id, cycleId: now, employeeId: ids.steady, stage: 'manager', selfSubmittedAt: new Date() }
		]);
		await tx.insert(attendanceDays).values(
			['2026-11-02', '2026-11-03', '2026-11-04'].map((date) => ({
				tenantId: tenant.id,
				employeeId: ids.risky,
				date,
				status: 'absent'
			}))
		);
		await tx.insert(attendanceDays).values({
			tenantId: tenant.id,
			employeeId: ids.steady,
			date: '2026-11-02',
			status: 'present'
		});
		await tx.insert(employeeHistory).values([
			{
				tenantId: tenant.id,
				employeeId: ids.risky,
				field: 'managerId',
				oldValue: 'x',
				newValue: 'Mina Manager',
				createdAt: new Date('2026-10-01T00:00:00Z')
			},
			{
				tenantId: tenant.id,
				employeeId: ids.steady,
				field: 'managerId',
				oldValue: 'x',
				newValue: 'Mina Manager',
				createdAt: new Date('2025-01-01T00:00:00Z')
			}
		]);
		await tx.insert(resignations).values({
			tenantId: tenant.id,
			employeeId: ids.risky,
			requestedByUserId: by,
			submittedOn: '2026-11-20',
			noticeDays: 30,
			requestedLastDay: '2026-12-20',
			reason: 'Moving',
			status: 'pending_hr'
		});
		const [opening] = await tx
			.insert(jobOpenings)
			.values({ tenantId: tenant.id, title: 'Engineer', departmentId: dept.Engineering, headcount: 2 })
			.returning();
		const [stage] = await tx
			.insert(pipelineStages)
			.values({ tenantId: tenant.id, openingId: opening.id, name: 'Hired', sortOrder: 9, kind: 'hired' })
			.returning();
		const [cand] = await tx
			.insert(candidates)
			.values({ tenantId: tenant.id, openingId: opening.id, stageId: stage.id, fullName: 'Nadia New' })
			.returning();
		await tx.insert(candidateStageHistory).values({ tenantId: tenant.id, candidateId: cand.id, toStageId: stage.id });
	});
});

afterAll(closePools);

describe('attrition scores', () => {
	it('does nothing while the module is off', async () => {
		expect(await at('2026-11-28', () => scoreTenant(tenant.id))).toBe(0);
		expect(await scores()).toEqual({});
	});

	it('scores every current employee once a day with the expected factors', async () => {
		await turnOn(tenant);
		expect(await at('2026-11-28', () => scoreTenant(tenant.id))).toBe(4);
		expect(await at('2026-11-28', () => scoreTenant(tenant.id))).toBe(0);
		const s = await scores();
		expect(Object.keys(s).sort()).toEqual([ids.mgr, ids.risky, ids.steady, ids.old].sort());
		expect(s[ids.risky]).toEqual({
			score: 100,
			factors: ['notice', 'low_review', 'absence', 'manager_change', 'tenure_under_1y']
		});
		expect(s[ids.steady]).toEqual({ score: 0, factors: [] });
		expect(s[ids.old]).toEqual({ score: 30, factors: ['no_raise', 'reviews_missing'] });
		expect(s[ids.mgr]).toEqual({ score: 30, factors: ['no_raise', 'reviews_missing'] });
	});

	it('recomputes the next day from fresh data', async () => {
		await withTenant(sys(), (tx) =>
			tx.update(resignations).set({ status: 'withdrawn' }).where(eq(resignations.employeeId, ids.risky))
		);
		expect(await at('2026-11-29', () => scoreTenant(tenant.id))).toBe(4);
		expect((await scores())[ids.risky]).toEqual({
			score: 65,
			factors: ['low_review', 'absence', 'manager_change', 'tenure_under_1y']
		});
	});

	it('hides every score, including their own, from anyone without the salary flag', async () => {
		for (const m of [who.emp, who.hra])
			expect(await withTenant(userCtx(m), (tx) => tx.select().from(attritionScores))).toEqual([]);
	});

	it('keeps each tenant to its own scores', async () => {
		await turnOn(other);
		expect(await at('2026-11-29', () => scoreTenant(other.id))).toBe(1);
		expect(Object.keys(await scores(other))).toEqual([ids.far]);
		expect(Object.keys(await scores())).not.toContain(ids.far);
		const page = await at('2026-11-29', () => attritionPage(who.hr, { people: '1', department: null }));
		expect(page.people!.map((p) => p.id)).not.toContain(ids.far);
		expect(page.total).toBe(4);
	});
});

describe('retention page', () => {
	it('refuses anyone without analytics, salary and performance access for everyone', async () => {
		const narrow = {
			...who.hr,
			access: {
				...who.hr.access,
				isOwner: false,
				grants: { 'analytics.read': ['all'], 'salary.read': ['all'], 'performance.read': ['team'] }
			}
		} as unknown as Member;
		for (const m of [who.hra, who.emp, narrow])
			expect(await code(attritionPage(m, { people: '1', department: null }))).toBe('forbidden');
	});

	it('shows aggregates first and names only behind a second request that is audited', async () => {
		const page = await at('2026-11-29', () => attritionPage(who.hr, { people: null, department: null }));
		expect(page.people).toBeNull();
		expect(page.computedOn).toBe('2026-11-29');
		expect(page.departments.find((d) => d.name === 'Engineering')).toMatchObject({
			people: 3,
			high: 1,
			medium: 1,
			average: 32
		});
		expect(page.teams.find((g) => g.name === 'Mina Manager')).toEqual({
			key: ids.mgr,
			name: 'Mina Manager',
			people: 2,
			average: null,
			high: null,
			medium: null
		});
		const audited = () =>
			withTenant(sys(), (tx) =>
				tx
					.select()
					.from(auditLog)
					.where(and(eq(auditLog.event, 'attrition.people'), eq(auditLog.actorUserId, who.hr.user.userId)))
			);
		const before = (await audited()).length;
		await at('2026-11-29', () => attritionPage(who.hr, { people: null, department: null }));
		expect(await audited()).toHaveLength(before);

		const list = await at('2026-11-29', () => attritionPage(who.hr, { people: '1', department: dept.Operations }));
		expect(list.people!.map((p) => p.name)).toEqual(['Omar Old']);
		expect(list.people![0]).toMatchObject({
			band: 'medium',
			factors: ['No pay change in 18 months', 'No review in the last two closed cycles']
		});
		const all = await at('2026-11-29', () => attritionPage(who.hr, { people: '1', department: 'nonsense' }));
		expect(all.department).toBeNull();
		expect(all.people![0].name).toBe('Rafi Risk');
		expect(await audited()).toHaveLength(before + 2);
	});

	it('forecasts headcount by department from openings, fill rate and attrition', async () => {
		const page = await at('2026-11-29', () => attritionPage(who.hr, { people: null, department: null }));
		expect(page.forecast.fillRate).toBe(50);
		const by = Object.fromEntries(page.forecast.rows.map((r) => [r.department, r]));
		expect(by.Engineering).toMatchObject({ current: 3, open: 2, attrition: 33.3, forecast: 3 });
		expect(by.Operations).toMatchObject({ current: 1, open: 0, attrition: 0, forecast: 1 });
	});
});

describe('edge cases', () => {
	it('flags notice from the employee status and ignores resignations that no longer apply', async () => {
		ids.nora = await hire(other, 'Nora Notice', '2020-01-01');
		ids.rita = await hire(other, 'Rita Rehired', '2026-03-01');
		ids.walt = await hire(other, 'Walt Withdrawn', '2020-01-01');
		await member('boss', ['owner'], null, other);
		await withTenant(sal(other), async (tx) => {
			await tx.update(employees).set({ status: 'notice', exitDate: '2026-12-31' }).where(eq(employees.id, ids.nora));
			const quit = (employeeId: string, submittedOn: string, status: 'approved' | 'pending_hr') => ({
				tenantId: other.id,
				employeeId,
				requestedByUserId: who.boss.user.userId,
				submittedOn,
				noticeDays: 30,
				requestedLastDay: submittedOn,
				reason: 'Leaving',
				status
			});
			await tx
				.insert(resignations)
				.values([quit(ids.rita, '2025-05-01', 'pending_hr'), quit(ids.walt, '2026-10-01', 'approved')]);
			const [ghost] = await tx.insert(departments).values({ tenantId: other.id, name: 'Ghost' }).returning();
			await tx
				.insert(jobOpenings)
				.values({ tenantId: other.id, title: 'First hire', departmentId: ghost.id, headcount: 3 });
		});
		expect(await at('2026-11-30', () => scoreTenant(other.id))).toBe(4);
		const s = await scores(other);
		expect(s[ids.nora].factors).toContain('notice');
		expect(s[ids.rita].factors).not.toContain('notice');
		expect(s[ids.walt].factors).not.toContain('notice');
		const page = await at('2026-11-30', () => attritionPage(who.boss, { people: null, department: null }));
		expect(page.forecast.rows.find((r) => r.department === 'Ghost')).toMatchObject({ current: 0, open: 3 });
		expect(page.departments).toEqual([{ key: '', name: 'No department', people: 4, average: 28, high: 1, medium: 0 }]);
	});

	it('scores a large tenant in one insert within a minute', async () => {
		const big = await createTenant('attr3');
		await ownerPool().sql`update tenants set status = 'suspended' where id = ${big.id}`;
		await withTenant(sys(big), (tx) => seedTenant(tx, big.id, TEST_LOCALE));
		await turnOn(big);
		await withTenant(sys(big), (tx) =>
			tx.execute(sql`insert into employees (tenant_id, code, full_name, join_date, status)
				select ${big.id}, 'B' || n, 'Bulk ' || n, '2020-01-01', 'active' from generate_series(1, 13200) n`)
		);
		expect(await at('2026-11-30', () => scoreTenant(big.id))).toBe(13200);
		expect(Object.keys(await scores(big))).toHaveLength(13200);
	}, 60_000);
});
