import { and, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import type { DashboardChart } from '../dashboard-chart';
import { money } from '../money';
import { addDays, addMonths } from './dates';
import { attendanceDays, employees, leaveRequestDays, leaveRequests, shifts } from './db/schema';
import { can, type Access } from './rbac/access';
import { resolveScope, scopeWhere } from './rbac/scope';
import { expenseReport, mealReport, payrollCostReport } from './reports/money';
import { headcountReport, recruitmentReport } from './reports/people';
import { attendanceReport, leaveReport, utilisationReport } from './reports/time';
import type { ReportDef, Row, Section } from './reports/types';
import type { Tx } from './tenancy';

type Ctx = { tx: Tx; a: Access; today: string; currency: string };
type OwnLeave = { id: string; name: string; unlimited: boolean; booked: number; pending: number; available: number };

export const lastMonths = (today: string, n: number) =>
	Array.from({ length: n }, (_, i) => addMonths(today.slice(0, 7), i - n + 1));
export const lastDays = (today: string, n: number) => Array.from({ length: n }, (_, i) => addDays(today, i - n + 1));
export const monthLabel = (ym: string) =>
	new Date(`${ym}-01T00:00:00Z`).toLocaleString('en', { month: 'short', year: 'numeric', timeZone: 'UTC' });
export const dayLabel = (date: string) =>
	new Date(`${date}T00:00:00Z`).toLocaleString('en', { day: 'numeric', month: 'short', timeZone: 'UTC' });

const WORKING = ['present', 'late', 'half_day', 'absent', 'wfh'];
const ATTENDED = ['present', 'late', 'half_day', 'wfh'];
const round1 = (n: number) => Math.round(n * 10) / 10;
const hours = (minutes: number) => round1(minutes / 60);
const sum = (list: (number | null)[]) => round1(list.reduce<number>((n, v) => n + (v ?? 0), 0));
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const cash = (currency: string, amount: number) => money(Math.round(amount * 100), currency);
const monthStart = (today: string) => `${today.slice(0, 7)}-01`;

async function build(c: Ctx, def: ReportDef, from: string) {
	return def.build(c.tx, {
		scope: await resolveScope(c.tx, c.a, def.permission),
		params: { from, to: c.today, departmentId: null, departmentName: null },
		access: c.a
	});
}

const section = (sections: Section[], key: string) => sections.find((s) => s.key === key)!;
const withoutTotal = (rows: Row[]) => rows.slice(0, -1);
const totalOf = (rows: Row[]) => rows.at(-1)!.cells;
const byValue = (pairs: [string, number][]) => pairs.filter(([, v]) => v > 0).sort((x, y) => y[1] - x[1]);

async function myHours(c: Ctx, employeeId: string): Promise<DashboardChart> {
	const days = lastDays(c.today, 14);
	const rows = await c.tx
		.select({
			date: attendanceDays.date,
			worked: attendanceDays.workedMinutes,
			shift: sql<number>`case when ${inArray(attendanceDays.status, WORKING)} then coalesce(${shifts.fullDayMinutes}, 0) else 0 end`
		})
		.from(attendanceDays)
		.leftJoin(shifts, eq(shifts.id, attendanceDays.shiftId))
		.where(
			and(
				eq(attendanceDays.employeeId, employeeId),
				gte(attendanceDays.date, days[0]),
				lte(attendanceDays.date, c.today)
			)
		);
	const on = new Map(rows.map((r) => [r.date, r]));
	const worked = days.map((d) => hours(on.get(d)?.worked ?? 0));
	const shift = days.map((d) => hours(Number(on.get(d)?.shift ?? 0)));
	return {
		id: 'my-hours',
		group: 'me',
		title: 'My hours, last 14 days',
		summary: `${plural(sum(worked), 'hour')} worked against ${sum(shift)} scheduled.`,
		href: 'attendance',
		kind: 'bar',
		labels: days.map(dayLabel),
		series: [
			{ label: 'Worked', data: worked },
			{ label: 'Shift', data: shift, line: true }
		],
		unit: 'hours',
		empty: rows.length ? null : 'No attendance yet. Clock in on the Attendance page.'
	};
}

async function myLeave(c: Ctx, employeeId: string, fy: number, own: OwnLeave[]): Promise<DashboardChart> {
	const size = sql`case when ${leaveRequestDays.session} = 'full' then 1 else 0.5 end`;
	const taken = await c.tx
		.select({ typeId: leaveRequests.leaveTypeId, days: sql<string>`sum(${size})` })
		.from(leaveRequestDays)
		.innerJoin(leaveRequests, eq(leaveRequests.id, leaveRequestDays.requestId))
		.where(
			and(
				eq(leaveRequestDays.employeeId, employeeId),
				eq(leaveRequestDays.fiscalYear, fy),
				eq(leaveRequestDays.status, 'approved'),
				lte(leaveRequestDays.date, c.today)
			)
		)
		.groupBy(leaveRequests.leaveTypeId);
	const used = new Map(taken.map((t) => [t.typeId, Number(t.days)]));
	const usedDays = own.map((l) => used.get(l.id) ?? 0);
	const left = own.map((l) => (l.unlimited ? null : Math.max(l.available, 0)));
	return {
		id: 'my-leave',
		group: 'me',
		title: 'My leave this year',
		summary: `${plural(sum(usedDays), 'day')} used, ${plural(sum(left), 'day')} left${own.some((l) => l.unlimited) ? ' (unlimited types not counted)' : ''}.`,
		href: 'leave',
		kind: 'bar',
		horizontal: true,
		stacked: true,
		labels: own.map((l) => l.name),
		series: [
			{ label: 'Used', data: usedDays },
			{ label: 'Booked', data: own.map((l) => l.booked) },
			{ label: 'Pending', data: own.map((l) => l.pending) },
			{ label: 'Left', data: left }
		],
		unit: 'days',
		empty: own.length ? null : 'No leave types apply to you yet.'
	};
}

async function teamToday(c: Ctx): Promise<DashboardChart> {
	const scope = await resolveScope(c.tx, c.a, 'attendance.read');
	const count = (where: SQL) => sql<number>`count(*) filter (where ${where})::int`;
	const [t] = await c.tx
		.select({
			present: count(sql`${attendanceDays.status} in ('present', 'wfh', 'half_day')`),
			late: count(sql`${attendanceDays.status} = 'late'`),
			leave: count(sql`${attendanceDays.status} = 'on_leave'`),
			notIn: count(sql`${attendanceDays.status} is null or ${attendanceDays.status} = 'absent'`),
			everyone: sql<number>`count(*)::int`
		})
		.from(employees)
		.leftJoin(attendanceDays, and(eq(attendanceDays.employeeId, employees.id), eq(attendanceDays.date, c.today)))
		.where(
			and(
				scopeWhere(scope, employees.id),
				lte(employees.joinDate, c.today),
				sql`(${employees.exitDate} is null or ${employees.exitDate} >= ${c.today})`,
				sql`${employees.status} <> 'exited'`
			)
		);
	const working = t.present + t.late + t.leave + t.notIn;
	return {
		id: 'team-today',
		group: 'team',
		title: 'Team today',
		summary: `${t.present + t.late} of ${working} in, ${t.late} late, ${t.leave} on leave, ${t.notIn} not in yet.`,
		href: 'attendance',
		kind: 'bar',
		horizontal: true,
		stacked: true,
		labels: ['Today'],
		series: [
			{ label: 'Present', data: [t.present] },
			{ label: 'Late', data: [t.late] },
			{ label: 'On leave', data: [t.leave] },
			{ label: 'Not in', data: [t.notIn] }
		],
		unit: 'count',
		empty: !t.everyone ? 'No one is in your team yet.' : working ? null : 'Today is a day off for everyone.'
	};
}

async function lateWeeks(c: Ctx): Promise<DashboardChart> {
	const scope = await resolveScope(c.tx, c.a, 'attendance.read');
	const from = addDays(c.today, -55);
	const rows = await c.tx
		.select({ date: attendanceDays.date, late: sql<number>`count(*)::int` })
		.from(attendanceDays)
		.innerJoin(employees, eq(employees.id, attendanceDays.employeeId))
		.where(
			and(
				scopeWhere(scope, employees.id),
				eq(attendanceDays.status, 'late'),
				gte(attendanceDays.date, from),
				lte(attendanceDays.date, c.today)
			)
		)
		.groupBy(attendanceDays.date);
	const weeks = Array.from({ length: 8 }, () => 0);
	for (const r of rows) weeks[7 - Math.floor((Date.parse(c.today) - Date.parse(r.date)) / (7 * 86_400_000))] += r.late;
	return {
		id: 'late-weeks',
		group: 'team',
		title: 'Late arrivals, last 8 weeks',
		summary: `${plural(weeks[7], 'late arrival')} in the last 7 days, ${weeks[6]} the week before.`,
		href: 'attendance',
		kind: 'line',
		labels: weeks.map((_, i) => dayLabel(addDays(from, i * 7))),
		series: [{ label: 'Late arrivals', data: weeks }],
		unit: 'count',
		empty: null
	};
}

async function people(c: Ctx, thisMonth: Section): Promise<DashboardChart[]> {
	const months = lastMonths(c.today, 12);
	const scope = await resolveScope(c.tx, c.a, 'report.headcount');
	const rows = await c.tx.execute<{ month: string; headcount: number; joiners: number; leavers: number }>(sql`
		select to_char(m.start, 'YYYY-MM') as month,
			count(${employees.id}) filter (where ${employees.joinDate} <= m.last and (${employees.exitDate} is null or ${employees.exitDate} > m.last))::int as headcount,
			count(${employees.id}) filter (where ${employees.joinDate} between m.start and m.last)::int as joiners,
			count(${employees.id}) filter (where ${employees.exitDate} between m.start and m.last)::int as leavers
		from (
			select s::date as start, least((s + interval '1 month' - interval '1 day')::date, ${c.today}::date) as last
			from generate_series(${`${months[0]}-01`}::date, ${c.today}::date, interval '1 month') s
		) m
		left join ${employees} on ${scopeWhere(scope, employees.id)} and ${employees.joinDate} <= m.last
		group by m.start
		order by m.start`);
	const year = section(await build(c, headcountReport, `${months[0]}-01`), 'departments');
	const at = new Map(rows.map((r) => [r.month, r]));
	const of = (key: 'headcount' | 'joiners' | 'leavers') => months.map((m) => Number(at.get(m)?.[key] ?? 0));
	const headcount = of('headcount');
	const joiners = of('joiners');
	const leavers = of('leavers');
	const attrition = totalOf(year.rows).attrition;
	const departments = byValue(
		withoutTotal(thisMonth.rows).map((r) => [String(r.cells.department), Number(r.cells.end)])
	);
	const labels = months.map(monthLabel);
	const nobody =
		headcount.every((n) => !n) && !sum(leavers) ? 'No employees yet. Add people on the Employees page.' : null;
	return [
		{
			id: 'headcount-trend',
			group: 'people',
			title: 'Headcount, last 12 months',
			summary: `${plural(headcount[11], 'person', 'people')} now, ${headcount[11] === headcount[0] ? 'the same as' : `${headcount[11] > headcount[0] ? 'up' : 'down'} ${Math.abs(headcount[11] - headcount[0])} since`} ${labels[0]}.`,
			href: 'reports/headcount',
			kind: 'line',
			labels,
			series: [{ label: 'Headcount', data: headcount }],
			unit: 'count',
			empty: nobody
		},
		{
			id: 'joiners-leavers',
			group: 'people',
			title: 'Joiners and leavers per month',
			summary: `${sum(joiners)} joined and ${sum(leavers)} left in 12 months.`,
			href: 'reports/headcount',
			kind: 'bar',
			labels,
			series: [
				{ label: 'Joined', data: joiners },
				{ label: 'Left', data: leavers }
			],
			unit: 'count',
			kpi: { value: attrition === null ? '—' : `${attrition}%`, label: 'Attrition, 12 months' },
			empty: nobody
		},
		{
			id: 'headcount-departments',
			group: 'people',
			title: 'Headcount by department',
			summary:
				departments.length > 1
					? `${departments[0][0]} is the largest, with ${plural(departments[0][1], 'person', 'people')}.`
					: '',
			href: 'reports/headcount',
			kind: 'bar',
			horizontal: true,
			labels: departments.map(([d]) => d),
			series: [{ label: 'People', data: departments.map(([, n]) => n) }],
			unit: 'count',
			empty: departments.length ? null : 'No employees yet. Add people on the Employees page.'
		}
	];
}

async function attendanceRate(c: Ctx): Promise<DashboardChart> {
	const days = lastDays(c.today, 30);
	const scope = await resolveScope(c.tx, c.a, attendanceReport.permission);
	const rows = await c.tx
		.select({
			date: attendanceDays.date,
			attended: sql<number>`count(*) filter (where ${inArray(attendanceDays.status, ATTENDED)})::int`,
			absent: sql<number>`count(*) filter (where ${attendanceDays.status} = 'absent')::int`
		})
		.from(attendanceDays)
		.innerJoin(employees, eq(employees.id, attendanceDays.employeeId))
		.where(and(scopeWhere(scope, employees.id), gte(attendanceDays.date, days[0]), lte(attendanceDays.date, c.today)))
		.groupBy(attendanceDays.date);
	const on = new Map(rows.map((r) => [r.date, r]));
	const rate = days.map((d) => {
		const r = on.get(d);
		return r && r.attended + r.absent ? round1((r.attended / (r.attended + r.absent)) * 100) : null;
	});
	const attended = rows.reduce((n, r) => n + r.attended, 0);
	const expected = attended + rows.reduce((n, r) => n + r.absent, 0);
	return {
		id: 'attendance-rate',
		group: 'time',
		title: 'Attendance rate, last 30 days',
		summary: expected ? `${round1((attended / expected) * 100)}% of working days attended.` : '',
		href: 'reports/attendance',
		kind: 'line',
		labels: days.map(dayLabel),
		series: [{ label: 'Attended', data: rate }],
		unit: 'percent',
		empty: expected ? null : 'No attendance yet. Ask staff to clock in.'
	};
}

async function leaveByType(c: Ctx): Promise<DashboardChart> {
	const s = section(await build(c, leaveReport, monthStart(c.today)), 'departments');
	const total = totalOf(s.rows);
	const types = byValue(
		s.columns.filter((col) => col.key.startsWith('type_')).map((col) => [col.label, Number(total[col.key])])
	);
	return {
		id: 'leave-types',
		group: 'time',
		title: 'Leave taken this month',
		summary: `${plural(Number(total.total ?? 0), 'day')} of approved leave so far this month.`,
		href: 'reports/leave',
		kind: 'bar',
		horizontal: true,
		labels: types.map(([t]) => t),
		series: [{ label: 'Days', data: types.map(([, n]) => n) }],
		unit: 'days',
		empty: types.length ? null : 'No leave taken this month.'
	};
}

const FUNNEL = [
	['applied', 'Applied'],
	['interviewed', 'Interviewed'],
	['offered', 'Offered'],
	['accepted', 'Accepted'],
	['hired', 'Hired']
] as const;

async function hiring(c: Ctx): Promise<DashboardChart> {
	const total = totalOf(section(await build(c, recruitmentReport, addDays(c.today, -89)), 'openings').rows);
	const stages = FUNNEL.map(([k]) => Number(total[k] ?? 0));
	return {
		id: 'hiring-funnel',
		group: 'hiring',
		title: 'Hiring, last 90 days',
		summary: `${stages[0]} applied, ${stages[4]} hired, ${Number(total.rejected ?? 0)} rejected.`,
		href: 'reports/recruitment',
		kind: 'bar',
		horizontal: true,
		labels: FUNNEL.map(([, l]) => l),
		series: [{ label: 'Candidates', data: stages }],
		unit: 'count',
		empty: stages.some(Boolean) ? null : 'No candidates in the last 90 days.'
	};
}

export async function payrollMonths(c: Ctx): Promise<DashboardChart> {
	const months = lastMonths(c.today, 12);
	const rows = section(await build(c, payrollCostReport, `${months[0]}-01`), 'months').rows;
	const at = new Map(rows.map((r) => [String(r.cells.month), r.cells.gross]));
	const gross = months.map((m) => (at.get(m) == null ? null : Number(at.get(m))));
	const hidden = rows.some((r) => r.cells.gross === null);
	const latest = months.findLast((m) => at.get(m) != null);
	return {
		id: 'payroll-months',
		group: 'money',
		title: 'Payroll cost, last 12 months',
		summary: [
			latest ? `Gross pay ${cash(c.currency, Number(at.get(latest)))} in ${monthLabel(latest)}.` : '',
			hidden ? 'Months with fewer than 5 people in your scope are hidden.' : ''
		]
			.filter(Boolean)
			.join(' '),
		href: 'reports/payroll',
		kind: 'bar',
		labels: months.map(monthLabel),
		series: [{ label: 'Gross pay', data: gross }],
		unit: 'money',
		currency: c.currency,
		empty: rows.length ? null : 'No approved payroll in the last 12 months.'
	};
}

async function expenses(c: Ctx): Promise<DashboardChart> {
	const rows = section(await build(c, expenseReport, monthStart(c.today)), 'categories').rows;
	const categories = byValue(withoutTotal(rows).map((r) => [String(r.cells.category), Number(r.cells.total)]));
	return {
		id: 'expense-categories',
		group: 'money',
		title: 'Expenses this month',
		summary: `${cash(c.currency, Number(totalOf(rows).total))} approved or paid so far this month.`,
		href: 'reports/expense',
		kind: 'bar',
		horizontal: true,
		labels: categories.map(([k]) => k),
		series: [{ label: 'Amount', data: categories.map(([, n]) => n) }],
		unit: 'money',
		currency: c.currency,
		empty: categories.length ? null : 'No approved expenses this month.'
	};
}

async function meals(c: Ctx): Promise<DashboardChart> {
	const rows = section(await build(c, mealReport, monthStart(c.today)), 'meals').rows;
	const meals = withoutTotal(rows).filter((r) => Number(r.cells.cost) > 0);
	const total = totalOf(rows);
	return {
		id: 'meal-cost',
		group: 'money',
		title: 'Meal cost this month',
		summary: `Meals cost ${cash(c.currency, Number(total.cost))}; the company pays ${cash(c.currency, Number(total.company))}.`,
		href: 'reports/meal',
		kind: 'bar',
		horizontal: true,
		stacked: true,
		labels: meals.map((r) => String(r.cells.meal)),
		series: [
			{ label: 'Staff share', data: meals.map((r) => Number(r.cells.staff)) },
			{ label: 'Company share', data: meals.map((r) => Number(r.cells.company)) }
		],
		unit: 'money',
		currency: c.currency,
		empty: meals.length ? null : 'No meals ordered this month.'
	};
}

async function utilisation(c: Ctx): Promise<DashboardChart> {
	const rows = section(await build(c, utilisationReport, addDays(c.today, -27)), 'departments').rows;
	const departments = withoutTotal(rows).filter((r) => r.cells.utilisation !== null);
	const total = totalOf(rows);
	return {
		id: 'utilisation',
		group: 'work',
		title: 'Utilisation, last 4 weeks',
		summary:
			total.utilisation === null ? '' : `Billable hours are ${total.utilisation}% of capacity across departments.`,
		href: 'reports/utilisation',
		kind: 'bar',
		horizontal: true,
		labels: departments.map((r) => String(r.cells.department)),
		series: [{ label: 'Utilisation', data: departments.map((r) => Number(r.cells.utilisation)) }],
		unit: 'percent',
		empty: Number(total.logged) ? null : 'No approved timesheets in the last 4 weeks.'
	};
}

export async function liveCharts(c: Ctx, own: { fy: number; rows: OwnLeave[] } | null): Promise<DashboardChart[]> {
	const { a } = c;
	const charts: DashboardChart[] = [];
	if (a.employeeId && can(a, 'attendance.punch')) charts.push(await myHours(c, a.employeeId));
	if (a.employeeId && own) charts.push(await myLeave(c, a.employeeId, own.fy, own.rows));
	if (can(a, 'leave.approve') && can(a, 'attendance.read')) charts.push(await teamToday(c), await lateWeeks(c));
	return charts;
}

export async function reportCharts(c: Ctx, thisMonth: Section | null): Promise<DashboardChart[]> {
	const { a } = c;
	const charts: DashboardChart[] = [];
	if (thisMonth) charts.push(...(await people(c, thisMonth)));
	if (can(a, 'report.attendance')) charts.push(await attendanceRate(c));
	if (can(a, 'report.leave')) charts.push(await leaveByType(c));
	if (can(a, 'report.recruitment')) charts.push(await hiring(c));
	if (can(a, 'report.expense')) charts.push(await expenses(c));
	if (can(a, 'report.meal')) charts.push(await meals(c));
	if (can(a, 'report.utilisation')) charts.push(await utilisation(c));
	return charts;
}
