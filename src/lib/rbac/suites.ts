import type { Permission } from './permissions';

export const SUITES = [
	'payroll',
	'recruitment',
	'performance',
	'projects',
	'expenses',
	'assets',
	'helpdesk',
	'travel',
	'meals',
	'learning'
] as const;

export type Suite = (typeof SUITES)[number];

export const LICENCE_SUITE: Record<Permission, Suite | 'core'> = {
	'employee.read': 'core',
	'employee.create': 'core',
	'employee.update': 'core',
	'employee.delete': 'core',
	'employee.sensitive.read': 'core',
	'employee.sensitive.update': 'core',
	'document.read': 'core',
	'document.manage': 'core',
	'org.manage': 'core',
	'settings.manage': 'core',
	'attendance.read': 'core',
	'attendance.punch': 'core',
	'attendance.manage': 'core',
	'attendance.approve': 'core',
	'schedule.read': 'core',
	'schedule.manage': 'core',
	'schedule.approve': 'core',
	'schedule.swap': 'core',
	'leave.read': 'core',
	'leave.request': 'core',
	'leave.approve': 'core',
	'leave.manage': 'core',
	'payroll.read': 'payroll',
	'payroll.run': 'payroll',
	'payroll.approve': 'payroll',
	'salary.read': 'payroll',
	'salary.update': 'payroll',
	'salary.approve': 'payroll',
	'comp.propose': 'payroll',
	'comp.manage': 'payroll',
	'loan.request': 'payroll',
	'loan.approve': 'payroll',
	'travel.request': 'travel',
	'travel.approve': 'travel',
	'travel.manage': 'travel',
	'travel.read': 'travel',
	'form.manage': 'core',
	'form.read': 'core',
	'meal.order': 'meals',
	'meal.manage': 'meals',
	'meal.billing': 'meals',
	'recruitment.read': 'recruitment',
	'recruitment.manage': 'recruitment',
	'interview.feedback': 'recruitment',
	'performance.read': 'performance',
	'performance.review': 'performance',
	'performance.manage': 'performance',
	'project.read': 'projects',
	'project.manage': 'projects',
	'timesheet.submit': 'projects',
	'timesheet.approve': 'projects',
	'workplan.edit': 'projects',
	'expense.submit': 'expenses',
	'expense.approve': 'expenses',
	'expense.pay': 'expenses',
	'asset.read': 'assets',
	'asset.manage': 'assets',
	'helpdesk.submit': 'helpdesk',
	'helpdesk.manage': 'helpdesk',
	'helpdesk.confidential': 'helpdesk',
	'announcement.manage': 'core',
	'policy.manage': 'core',
	'kb.manage': 'core',
	'analytics.read': 'core',
	'chat.moderate': 'core',
	'chat.export': 'core',
	'letter.issue': 'core',
	'report.headcount': 'core',
	'report.attendance': 'core',
	'report.leave': 'core',
	'report.payroll': 'payroll',
	'report.meal': 'meals',
	'report.recruitment': 'recruitment',
	'report.expense': 'expenses',
	'report.utilisation': 'projects',
	'report.weekly': 'projects',
	'user.manage': 'core',
	'role.manage': 'core',
	'audit.read': 'core',
	'audit.sensitive': 'core',
	'data.export': 'core',
	'directory.read': 'core',
	'calendar.read': 'core',
	'event.manage': 'core',
	'survey.manage': 'core',
	'kudos.moderate': 'core',
	'skill.manage': 'learning',
	'skill.validate': 'learning',
	'course.manage': 'learning',
	'course.report': 'learning',
	'signature.manage': 'core',
	'ai.use': 'core',
	'ai.manage': 'core',
	'api.manage': 'core',
	'sso.manage': 'core'
};

const keepsWhenLapsed = (p: Permission) => p.endsWith('.read') || p.startsWith('report.');

export function suiteAllows(licensed: readonly string[] | '*', lapsed: readonly string[]) {
	if (licensed === '*') return () => true;
	return (p: Permission) => {
		const suite = LICENCE_SUITE[p];
		return suite === 'core' || licensed.includes(suite) || (lapsed.includes(suite) && keepsWhenLapsed(p));
	};
}

export const SUITE_PATHS: Record<Suite, readonly string[]> = {
	payroll: ['payroll', 'payslips', 'loans', 'settings/payroll', 'settings/tax', 'settings/loans'],
	recruitment: ['recruitment'],
	performance: ['performance'],
	projects: ['projects', 'timesheets', 'work-plan'],
	expenses: ['expenses'],
	assets: ['assets'],
	helpdesk: ['helpdesk', 'settings/helpdesk'],
	travel: ['travel'],
	meals: ['meals', 'settings/meals'],
	learning: ['learning', 'skills']
};

export const suiteOfPath = (path: string): Suite | null =>
	SUITES.find((s) => SUITE_PATHS[s].some((p) => path === p || path.startsWith(`${p}/`))) ?? null;
