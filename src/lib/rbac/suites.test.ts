import { existsSync, globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PERMISSIONS } from './permissions';
import { SETTING_SECTIONS } from '../settings-sections';
import { LICENCE_SUITE, SUITE_PATHS, SUITES, suiteAllows, suiteOfPath } from './suites';

describe('licence suites', () => {
	it('puts every permission in core or a known suite, and every suite has a permission', () => {
		for (const p of PERMISSIONS) expect(['core', ...SUITES]).toContain(LICENCE_SUITE[p]);
		for (const s of SUITES) expect(Object.values(LICENCE_SUITE)).toContain(s);
	});

	it('keeps core and licensed suites, and only reads and reports of lapsed ones', () => {
		const allows = suiteAllows(['payroll'], ['expenses']);
		expect(allows('employee.update')).toBe(true);
		expect(allows('payroll.run')).toBe(true);
		expect(allows('expense.approve')).toBe(false);
		expect(allows('report.expense')).toBe(true);
		expect(allows('asset.read')).toBe(false);
		expect(allows('asset.manage')).toBe(false);
		expect(suiteAllows('*', [])('asset.manage')).toBe(true);
	});

	it('maps suite pages to tenant routes that exist', () => {
		for (const s of SUITES)
			for (const path of SUITE_PATHS[s]) {
				const dir = `src/routes/t/[slug]/${path}`;
				const section = path.startsWith('settings/') && path.slice(9) in SETTING_SECTIONS;
				expect(section || existsSync(`${dir}/+page.server.ts`), path).toBe(true);
			}
		expect(suiteOfPath('payslips/abc/pdf')).toBe('payroll');
		expect(suiteOfPath('payrolls')).toBeNull();
		expect(suiteOfPath('settings/tax')).toBe('payroll');
		expect(suiteOfPath('settings/users')).toBeNull();
	});

	it('knows every raw role_permissions read outside rbac and which suite it routes work for', () => {
		const reviewed: Record<string, string> = {
			'src/lib/server/approval-chain.ts': 'the suite of the approved record',
			'src/lib/server/chat.ts': 'core (chat.moderate, chat.export)',
			'src/lib/server/helpdesk.ts': 'helpdesk',
			'src/lib/server/platform/tenants.ts': 'system role sync, writes only',
			'src/lib/server/public/kiosk.ts': 'core (attendance.manage)',
			'src/lib/server/recruitment.ts': 'recruitment (interview.feedback)',
			'src/lib/server/reports/shares.ts': 'the suite of the shared report',
			'src/lib/server/webhooks.ts': 'core (api.manage)'
		};
		const found = globSync('src/lib/server/**/*.ts')
			.filter((f) => !f.includes('/rbac/') && !f.includes('/db/schema') && !f.endsWith('.test.ts'))
			.filter((f) => /\brolePermissions\b|\brole_permissions\b/.test(readFileSync(f, 'utf8')))
			.sort();
		expect(found).toEqual(Object.keys(reviewed).sort());
	});
});
