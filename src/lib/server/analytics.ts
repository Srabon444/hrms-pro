import { desc, eq, ne, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { moduleOn } from '../modules';
import { auditEvent } from './audit';
import { authPool } from './db';
import { attritionScores, departments, employees, tenants } from './db/schema';
import { AppError } from './errors';
import { claimDay, tenantToday } from './lifecycle';
import { log } from './log';
import { moduleOverrides } from './modules';
import { scopesOf, userCtx, type Access, type requireMember } from './rbac/access';
import { rate } from './reports/people';
import { systemCtx, withTenant, type Tx } from './tenancy';

type Member = ReturnType<typeof requireMember>;

export const ATTRITION = { high: 60, medium: 30, people: 500, group: 3 };

export const FACTORS = {
	notice: { label: 'On notice', weight: 40 },
	no_raise: { label: 'No pay change in 18 months', weight: 20 },
	low_review: { label: 'Last review score below 300', weight: 20 },
	reviews_missing: { label: 'No review in the last two closed cycles', weight: 10 },
	absence: { label: 'More unplanned absence in 90 days than the team median', weight: 15 },
	manager_change: { label: 'New manager in the last 6 months', weight: 15 },
	tenure_under_1y: { label: 'Under 1 year of service', weight: 15 },
	tenure_1_2y: { label: '1 to 2 years of service', weight: 10 }
} as const;
export type Factor = keyof typeof FACTORS;

export type Facts = {
	tenureMonths: number;
	monthsSinceRaise: number;
	lastScore: number | null;
	missedTwo: boolean;
	absences: number;
	teamMedian: number | null;
	managerChanged: boolean;
	onNotice: boolean;
};

export function scoreOf(f: Facts): { score: number; factors: Factor[] } {
	const factors: Factor[] = [];
	if (f.onNotice) factors.push('notice');
	if (f.monthsSinceRaise > 18) factors.push('no_raise');
	if (f.lastScore !== null && f.lastScore < 300) factors.push('low_review');
	if (f.missedTwo) factors.push('reviews_missing');
	if (f.teamMedian !== null && f.absences > 0 && f.absences > f.teamMedian) factors.push('absence');
	if (f.managerChanged) factors.push('manager_change');
	if (f.tenureMonths < 12) factors.push('tenure_under_1y');
	else if (f.tenureMonths < 24) factors.push('tenure_1_2y');
	const score = Math.min(
		100,
		factors.reduce((sum, k) => sum + FACTORS[k].weight, 0)
	);
	return { score, factors };
}

export const bandOf = (score: number) =>
	score >= ATTRITION.high ? 'high' : score >= ATTRITION.medium ? 'medium' : 'low';

export const canSeeAttrition = (access: Access) =>
	(['analytics.read', 'salary.read', 'performance.read'] as const).every((p) => scopesOf(access, p).includes('all'));

type FactRow = {
	id: string;
	tenure_months: number;
	months_since_raise: number;
	last_score: number | null;
	missed_two: boolean;
	absences: number;
	team_median: number | null;
	manager_changed: boolean;
	on_notice: boolean;
};

async function factsFor(tx: Tx, today: string) {
	const day = sql`${today}::date`;
	const months = (from: SQL) =>
		sql`(extract(year from age(${day}, ${from})) * 12 + extract(month from age(${day}, ${from})))::int`;
	const absences = (who: SQL) =>
		sql`(select count(*) from attendance_days d where d.employee_id = ${who} and d.status = 'absent'
			and d.date > ${day} - 90 and d.date <= ${day})::int`;
	return tx.execute<FactRow>(sql`
		with cycles as materialized (
			select id, period_start from review_cycles where status = 'closed' order by period_end desc limit 2
		)
		select e.id,
			${months(sql`e.join_date`)} as tenure_months,
			${months(sql`coalesce((select max(sc.effective_from) from salary_changes sc where sc.employee_id = e.id
				and sc.status = 'approved' and sc.effective_from <= ${day}), e.join_date)`)} as months_since_raise,
			(select r.score from reviews r join review_cycles c on c.id = r.cycle_id
				where r.employee_id = e.id and r.stage = 'done' order by c.period_end desc limit 1) as last_score,
			(select count(*) from cycles c where c.period_start >= e.join_date) = 2
				and not exists (select 1 from reviews r join cycles c on c.id = r.cycle_id
					where r.employee_id = e.id and r.stage = 'done') as missed_two,
			${absences(sql`e.id`)} as absences,
			(select percentile_cont(0.5) within group (order by x.n) from employees p
				cross join lateral (select ${absences(sql`p.id`)} as n) x
				where p.manager_id = e.manager_id and p.status <> 'exited' and p.join_date <= ${day})::float8 as team_median,
			exists (select 1 from employee_history h where h.employee_id = e.id and h.field = 'managerId'
				and h.created_at >= ${day} - interval '6 months') as manager_changed,
			e.status = 'notice' or exists (select 1 from resignations r where r.employee_id = e.id
				and r.status in ('pending_manager', 'pending_hr') and r.submitted_on >= e.join_date) as on_notice
		from employees e
		where e.status <> 'exited' and e.join_date <= ${day}`);
}

export async function scoreTenant(tenantId: string) {
	return withTenant({ ...systemCtx(tenantId), salaryAll: true }, async (tx) => {
		if (!moduleOn(await moduleOverrides(tx), 'analytics')) return 0;
		const today = await tenantToday(tx);
		if (!(await claimDay(tx, tenantId, 'attrition_day', today))) return 0;
		const rows = await factsFor(tx, today);
		const scored = rows.map((r) => ({
			id: r.id,
			...scoreOf({
				tenureMonths: r.tenure_months,
				monthsSinceRaise: r.months_since_raise,
				lastScore: r.last_score,
				missedTwo: r.missed_two,
				absences: r.absences,
				teamMedian: r.team_median,
				managerChanged: r.manager_changed,
				onNotice: r.on_notice
			})
		}));
		await tx.delete(attritionScores);
		await tx.execute(sql`
			insert into attrition_scores (tenant_id, employee_id, score, factors, computed_on)
			select ${tenantId}::uuid, x.id, x.score, x.factors, ${today}::date
			from jsonb_to_recordset(${JSON.stringify(scored)}::jsonb) as x(id uuid, score smallint, factors text[])`);
		return rows.length;
	});
}

export async function runAttrition() {
	const list = await authPool().db.select({ id: tenants.id }).from(tenants).where(eq(tenants.status, 'active'));
	await list.reduce<Promise<void>>(
		(prior, t) =>
			prior.then(() =>
				scoreTenant(t.id)
					.then(() => undefined)
					.catch((err) => log.error({ tenantId: t.id, err: (err as Error).message }, 'attrition step failed'))
			),
		Promise.resolve()
	);
}

type Group = {
	key: string;
	name: string;
	people: number;
	average: number | null;
	high: number | null;
	medium: number | null;
};

const grouped = (rows: { key: string; name: string; score: number }[]): Group[] => {
	const map = new Map<string, { name: string; total: number; people: number; high: number; medium: number }>();
	for (const r of rows) {
		const g = map.get(r.key) ?? { name: r.name, total: 0, people: 0, high: 0, medium: 0 };
		g.total += r.score;
		g.people++;
		const band = bandOf(r.score);
		if (band === 'high') g.high++;
		if (band === 'medium') g.medium++;
		map.set(r.key, g);
	}
	return [...map]
		.map(([key, g]) => {
			const shown = g.people >= ATTRITION.group;
			return {
				key,
				name: g.name,
				people: g.people,
				average: shown ? Math.round(g.total / g.people) : null,
				high: shown ? g.high : null,
				medium: shown ? g.medium : null
			};
		})
		.sort(
			(x, y) => (y.high ?? -1) - (x.high ?? -1) || (y.average ?? -1) - (x.average ?? -1) || x.name.localeCompare(y.name)
		);
};

async function forecast(tx: Tx, today: string) {
	const rows = await tx.execute<{
		id: string | null;
		department: string | null;
		current: number;
		start: number;
		leavers: number;
		open: number;
	}>(sql`
		with span as (select ${today}::date as today, ${today}::date - interval '12 months' as start),
		staff as (
			select e.department_id as id,
				count(*) filter (where e.status <> 'exited' and e.join_date <= span.today)::int as current,
				count(*) filter (where e.join_date <= span.start and (e.exit_date is null or e.exit_date >= span.start))::int as start,
				count(*) filter (where e.exit_date > span.start and e.exit_date <= span.today)::int as leavers
			from employees e cross join span group by e.department_id
		),
		roles as (
			select department_id as id, sum(headcount)::int as open from job_openings where status = 'open' group by department_id
		),
		keys as (select id from staff union select id from roles)
		select k.id, d.name as department, coalesce(s.current, 0) as current, coalesce(s.start, 0) as start,
			coalesce(s.leavers, 0) as leavers, coalesce(r.open, 0) as open
		from keys k
		left join staff s on s.id is not distinct from k.id
		left join roles r on r.id is not distinct from k.id
		left join departments d on d.id = k.id
		order by d.name nulls last`);
	const [fill] = await tx.execute<{ hires: number; asked: number }>(sql`
		select
			(select count(*) from candidate_stage_history h join pipeline_stages p on p.id = h.to_stage_id
				where p.kind = 'hired' and h.created_at >= ${today}::date - interval '12 months')::int as hires,
			(select coalesce(sum(headcount), 0) from job_openings
				where created_at >= ${today}::date - interval '12 months')::int as asked`);
	const fillRate = fill.asked ? Math.min(1, fill.hires / fill.asked) : 0;
	return {
		fillRate: Math.round(fillRate * 100),
		rows: rows.map((r) => {
			const attrition = rate(r.leavers, r.start, r.current) ?? 0;
			return {
				id: r.id ?? '',
				department: r.department ?? 'No department',
				current: r.current,
				open: r.open,
				attrition,
				forecast: Math.max(0, Math.round(r.current + r.open * fillRate - (r.current * attrition) / 100))
			};
		})
	};
}

const peopleSchema = z.object({
	people: z.literal('1').optional().catch(undefined),
	department: z.uuid().optional().catch(undefined)
});

export async function attritionPage(m: Member, raw: { people: string | null; department: string | null }) {
	if (!canSeeAttrition(m.access))
		throw new AppError('forbidden', 'This page needs analytics, salary and performance access for everyone.', 403);
	const input = peopleSchema.parse({ people: raw.people ?? undefined, department: raw.department ?? undefined });
	await scoreTenant(m.tenant.id);
	const ctx = userCtx(m, { salaryAll: true });
	return withTenant(ctx, async (tx) => {
		const today = await tenantToday(tx);
		const manager = alias(employees, 'attrition_manager');
		const scored = await tx
			.select({
				id: employees.id,
				name: employees.fullName,
				code: employees.code,
				departmentId: employees.departmentId,
				managerId: employees.managerId,
				department: departments.name,
				manager: manager.fullName,
				score: attritionScores.score,
				factors: attritionScores.factors,
				computedOn: attritionScores.computedOn
			})
			.from(attritionScores)
			.innerJoin(employees, eq(employees.id, attritionScores.employeeId))
			.leftJoin(departments, eq(departments.id, employees.departmentId))
			.leftJoin(manager, eq(manager.id, employees.managerId))
			.where(ne(employees.status, 'exited'))
			.orderBy(desc(attritionScores.score), employees.fullName);
		const departmentsSeen = new Map(scored.map((r) => [r.departmentId ?? '', r.department ?? 'No department']));
		const showPeople = !!input.people;
		const list = showPeople
			? scored.filter((r) => !input.department || r.departmentId === input.department).slice(0, ATTRITION.people)
			: [];
		if (showPeople)
			await auditEvent(tx, ctx, 'attrition_scores', null, 'attrition.people', {
				department: input.department ?? 'all',
				shown: String(list.length)
			});
		return {
			computedOn: scored[0]?.computedOn ?? null,
			total: scored.length,
			departments: grouped(
				scored.map((r) => ({ key: r.departmentId ?? '', name: r.department ?? 'No department', score: r.score }))
			),
			teams: grouped(scored.map((r) => ({ key: r.managerId ?? '', name: r.manager ?? 'No manager', score: r.score }))),
			filters: [...departmentsSeen].filter(([id]) => id).map(([id, name]) => ({ id, name })),
			department: input.department ?? null,
			people: showPeople
				? list.map((r) => ({
						id: r.id,
						name: r.name,
						code: r.code,
						department: r.department ?? 'No department',
						manager: r.manager,
						score: r.score,
						band: bandOf(r.score),
						factors: r.factors.filter((f): f is Factor => f in FACTORS).map((f) => FACTORS[f].label)
					}))
				: null,
			forecast: await forecast(tx, today)
		};
	});
}
