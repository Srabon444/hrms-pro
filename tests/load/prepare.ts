import { execFileSync } from 'node:child_process';
import { prepareDatabase } from '../env';
import { loadEnv } from './env';

const password = process.env.LOAD_PASSWORD ?? '';
if (password.length < 10) throw new Error('Set LOAD_PASSWORD (10 or more characters) for the load-test users.');
const size = Number(process.env.LOAD_EMPLOYEES ?? 1000);
const today = new Date().toISOString().slice(0, 10);

await prepareDatabase(loadEnv);
execFileSync('node', ['--import', './tests/licence-test-preload.mjs', '--import', 'tsx', 'src/cli.ts', 'seed'], {
	env: { ...process.env, SEED_PASSWORD: password },
	stdio: ['ignore', 'ignore', 'inherit']
});

const { ownerPool, closePools } = await import('../../src/lib/server/db');
const { systemCtx } = await import('../../src/lib/server/tenancy');
const { loadAccess } = await import('../../src/lib/server/rbac/access');
const { createEmployee, EMPLOYMENT_FIELDS, PROFILE_FIELDS } = await import('../../src/lib/server/employees');
const { proposeSalary, decideSalary } = await import('../../src/lib/server/salaries');
const { requestLeave, decideLeave } = await import('../../src/lib/server/leave-requests');
const { toGrantMap } = await import('../../src/lib/rbac/grants');
const { SYSTEM_ROLES } = await import('../../src/lib/rbac/permissions');

const sql = ownerPool().sql;
const [tenant] = await sql`select id, slug, name from tenants where slug = 'demo'`;
const sys = systemCtx(tenant.id);
type Member = Parameters<typeof proposeSalary>[0];

async function member(email: string): Promise<Member> {
	const [row] = await sql`
		select u.id as user_id, m.id, m.employee_id from users u
		join memberships m on m.user_id = u.id and m.tenant_id = ${tenant.id}
		where u.email = ${email}`;
	const access = await loadAccess(tenant.id, { id: row.id, status: 'active', employeeId: row.employee_id });
	return { user: { userId: row.user_id }, tenant, access } as unknown as Member;
}

const pick = async (table: string) =>
	(await sql`select id from ${sql(table)} where tenant_id = ${tenant.id} order by id`).map((r) => r.id as string);
const [departments, designations, grades, branches] = await Promise.all(
	['departments', 'designations', 'grades', 'branches'].map(pick)
);
const [{ id: managerEmp }] = await sql`
	select m.employee_id as id from memberships m join users u on u.id = m.user_id where u.email = 'manager@demo.local'`;
const [{ password_hash: hash }] = await sql`select password_hash from users where email = 'staff@demo.local'`;
const [{ id: employeeRole }] = await sql`select id from roles where tenant_id = ${tenant.id} and key = 'employee'`;
const [{ id: leaveType }] = await sql`select id from leave_types where tenant_id = ${tenant.id} and code = 'casual'`;
const comps = await sql`select id, code from pay_components where tenant_id = ${tenant.id}`;
const comp = (code: string) => `c_${comps.find((c) => c.code === code)!.id}`;

const owner: Parameters<typeof createEmployee>[1] = {
	membershipId: '',
	employeeId: null,
	grants: toGrantMap(
		SYSTEM_ROLES.find((r) => r.key === 'owner')!.grants.map(([permission, scope]) => ({ permission, scope }))
	),
	roleKeys: ['owner'],
	isOwner: true
};
const blanks = Object.fromEntries(Object.keys({ ...PROFILE_FIELDS, ...EMPLOYMENT_FIELDS }).map((k) => [k, '']));
const payroll = await member('payroll@demo.local');
const finance = await member('finance@demo.local');
const hr = await member('hr@demo.local');
const leads: string[] = [];

for (let i = 0; i < size; i++) {
	const n = String(i + 1).padStart(4, '0');
	const email = `load${n}@demo.local`;
	const employeeId = await createEmployee(sys, owner, {
		...blanks,
		fullName: `Load Tester ${n}`,
		workEmail: email,
		personalEmail: '',
		phone: `+8801900${n.padStart(6, '0')}`,
		dateOfBirth: '1992-01-15',
		gender: i % 2 ? 'female' : 'male',
		departmentId: departments[i % departments.length],
		designationId: designations[i % designations.length],
		gradeId: grades[i % grades.length],
		branchId: branches[i % branches.length],
		managerId: i < 50 ? managerEmp : leads[i % 50],
		employmentType: 'full_time',
		joinDate: '2025-01-01',
		probationEndDate: '',
		status: 'active'
	});
	if (i < 50) leads.push(employeeId);
	const [user] = await sql`
		insert into users (email, password_hash, name) values (${email}, ${hash}, ${`Load Tester ${n}`}) returning id`;
	const [ms] = await sql`
		insert into memberships (tenant_id, user_id, employee_id) values (${tenant.id}, ${user.id}, ${employeeId}) returning id`;
	await sql`insert into membership_roles (tenant_id, membership_id, role_id) values (${tenant.id}, ${ms.id}, ${employeeRole})`;
	const basic = 40000 + (i % 40) * 2500;
	const changeId = await proposeSalary(payroll, {
		employeeId,
		effectiveFrom: '2025-01-01',
		reason: 'Joining salary',
		[comp('BASIC')]: String(basic),
		[comp('HOUSE_RENT')]: '50',
		[comp('MEDICAL')]: '5000',
		[comp('CONVEYANCE')]: '3500'
	});
	await decideSalary(finance, { changeId, decision: 'approve', note: '' });
	if (i % 2 === 0) {
		const d = new Date(`${today}T00:00:00Z`);
		d.setUTCDate(d.getUTCDate() + 14 + (i % 150));
		while ([5, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
		const day = d.toISOString().slice(0, 10);
		const asked = await requestLeave(await member(email), {
			leaveTypeId: leaveType,
			startDate: day,
			endDate: day,
			session: 'full',
			reason: 'Load test'
		}).then(
			() => true,
			(err) => {
				if (err?.code !== 'no_working_days') throw err;
				return false;
			}
		);
		if (asked && i % 4 === 0) {
			const [req] = await sql`select id from leave_requests where employee_id = ${employeeId}`;
			await decideLeave(hr, req.id, { decision: 'approve', note: '' });
		}
	}
	if ((i + 1) % 100 === 0) process.stderr.write(`${i + 1}/${size} employees\n`);
}

await sql`
	insert into attendance_days (tenant_id, employee_id, date, status, first_in, last_out, worked_minutes, late_minutes, time_zone)
	select ${tenant.id}, e.id, d::date,
		case when extract(isodow from d) in (5, 6) then 'weekend' when random() < 0.08 then 'late' else 'present' end,
		case when extract(isodow from d) in (5, 6) then null else d + interval '3 hours' + (random() * interval '40 minutes') end,
		case when extract(isodow from d) in (5, 6) then null else d + interval '12 hours' + (random() * interval '60 minutes') end,
		case when extract(isodow from d) in (5, 6) then 0 else 480 + (random() * 60)::int end,
		0, 'Asia/Dhaka'
	from employees e
	cross join generate_series(${today}::date - 120, ${today}::date - 1, interval '1 day') d
	where e.tenant_id = ${tenant.id} and e.work_email like 'load%'
	on conflict do nothing`;
await sql`analyze`;
const [{ employees }] = await sql`select count(*)::int as employees from employees where tenant_id = ${tenant.id}`;
await closePools();
process.stderr.write(`load database ready: ${employees} employees in /t/demo\n`);
process.exit(0);
