import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTestNow } from '../../src/lib/server/clock';
import { homeDashboard } from '../../src/lib/server/dashboard';
import { closePools, ownerPool } from '../../src/lib/server/db';
import { loadAccess } from '../../src/lib/server/rbac/access';
import { runReport } from '../../src/lib/server/reports';
import { userCtx } from '../../src/lib/server/rbac/access';
import { withTenant } from '../../src/lib/server/tenancy';
import { withLicence } from '../licence';
import { leakWorld, type LeakWorld, type Member, type Viewer } from './leak';

let w: LeakWorld;
const home = (m: Member) => withTestNow(w.now, () => homeDashboard(m));
const chart = async (m: Member, id: string) => (await home(m)).charts.find((c) => c.id === id);
const VIEWERS: Viewer[] = ['own', 'team', 'department', 'all', 'otherTenant'];

beforeAll(async () => {
	w = await leakWorld([
		'report.headcount',
		'report.attendance',
		'report.leave',
		'report.expense',
		'report.payroll',
		'attendance.read',
		'leave.approve'
	]);
	const day = (tenantId: string, employeeId: string, date: string, status: string) => ({
		tenant_id: tenantId,
		employee_id: employeeId,
		date,
		status
	});
	const { a, b, emp } = w;
	await ownerPool().sql`insert into attendance_days ${ownerPool().sql([
		day(a.id, emp.boss, '2026-11-26', 'present'),
		day(a.id, emp.ana, '2026-11-26', 'late'),
		day(a.id, emp.dee, '2026-11-26', 'on_leave'),
		day(a.id, emp.ana, '2026-11-25', 'present'),
		day(a.id, emp.bob, '2026-11-25', 'absent'),
		day(a.id, emp.ana, '2026-11-12', 'late'),
		day(b.id, emp.other, '2026-11-26', 'late')
	])}`;
});

afterAll(closePools);

describe('dashboard charts', () => {
	it('count headcount only inside each viewer scope and organisation', async () => {
		for (const key of VIEWERS) {
			const trend = await chart(w.viewers[key], 'headcount-trend');
			expect(trend!.series[0].data.at(-1), key).toBe(w.visible[key].length);
			expect(trend!.series[0].data.slice(0, 1), key).toEqual([0]);
		}
	});

	it('match the headcount report for the same period', async () => {
		for (const key of VIEWERS) {
			const m = w.viewers[key];
			const d = await home(m);
			const report = await withTestNow(w.now, () =>
				withTenant(userCtx(m), (tx) => runReport(tx, m.access, 'headcount', { from: '2025-12-01' }))
			);
			const all = report.sections[0].rows.at(-1)!.cells;
			const joiners = d.charts.find((c) => c.id === 'joiners-leavers')!;
			expect(
				joiners.series[0].data.reduce((n, v) => n! + v!, 0),
				key
			).toBe(all.joiners);
			expect(joiners.kpi!.value, key).toBe(all.attrition === null ? '—' : `${all.attrition}%`);
			expect(d.headcount!.end, key).toBe(d.charts.find((c) => c.id === 'headcount-trend')!.series[0].data.at(-1));
		}
	});

	it('split the team today inside the viewer scope', async () => {
		const values = async (key: Viewer) => (await chart(w.viewers[key], 'team-today'))!.series.map((s) => s.data[0]);
		expect(await values('team')).toEqual([1, 1, 0, 0]);
		expect(await values('department')).toEqual([0, 0, 1, 1]);
		expect(await values('all')).toEqual([1, 1, 1, 1]);
		expect(await values('otherTenant')).toEqual([0, 1, 0, 0]);
	});

	it('count late arrivals per week and attendance per day in scope', async () => {
		const late = (await chart(w.viewers.own, 'late-weeks'))!.series[0].data;
		expect(late.slice(-3)).toEqual([1, 0, 1]);
		const rate = (await chart(w.viewers.all, 'attendance-rate'))!.series[0].data;
		expect(rate.slice(-2)).toEqual([50, 100]);
		expect((await chart(w.viewers.department, 'attendance-rate'))!.series[0].data.slice(-2)).toEqual([0, null]);
	});

	it('drop charts of suites the licence leaves out', async () => {
		const m = w.viewers.all;
		const ids = async () => (await home(m)).charts.map((c) => c.id);
		expect(await ids()).toEqual(expect.arrayContaining(['expense-categories', 'payroll-months', 'leave-types']));
		await withLicence({ suites: [] }, async () => {
			const bare = {
				...m,
				access: await loadAccess(w.a.id, { id: m.access.membershipId, status: 'active', employeeId: null })
			} as Member;
			const left = (await home(bare)).charts.map((c) => c.id);
			expect(left).not.toContain('expense-categories');
			expect(left).not.toContain('payroll-months');
			expect(left).toContain('headcount-trend');
		});
	});
});
