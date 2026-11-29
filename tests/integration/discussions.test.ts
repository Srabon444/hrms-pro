import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODULE_IDS, MODULES } from '../../src/lib/modules';
import { sha256 } from '../../src/lib/server/auth/crypto';
import { createSession } from '../../src/lib/server/auth/session';
import { channelPage, chatHome } from '../../src/lib/server/chat';
import { closePools, ownerPool } from '../../src/lib/server/db';
import { memberships } from '../../src/lib/server/db/schema';
import { discussionFor, postDiscussion, removeDiscussion, type DiscussionType } from '../../src/lib/server/discussions';
import { saveModules } from '../../src/lib/server/modules';
import { addMember, seedTenant } from '../../src/lib/server/platform/tenants';
import { loadAccess, userCtx, type requireMember } from '../../src/lib/server/rbac/access';
import { closeRedis, redisReady, rkey } from '../../src/lib/server/redis';
import { globalSearch } from '../../src/lib/server/search';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

type Member = ReturnType<typeof requireMember>;
type Tenant = { id: string; slug: string };
let tenant: Tenant;
let other: Tenant;
const who: Record<string, Member> = {};
const emp: Record<string, string> = {};
const rec: Record<string, string> = {};
const sql = () => ownerPool().sql;
const one = async (q: Promise<{ id: string }[]>) => (await q)[0].id;
const code = (p: Promise<unknown>) =>
	p
		.then(() => 'ok')
		.catch((e: { code?: string; issues?: { message: string }[] }) =>
			e.issues ? `invalid: ${e.issues[0].message}` : (e.code ?? String(e))
		);
const modules = (t: Tenant, chat: boolean) =>
	saveModules(systemCtx(t.id), [...MODULE_IDS.filter((m) => MODULES[m].on), ...(chat ? (['chat'] as const) : [])]);
const view = (k: string, type: DiscussionType, id: string) =>
	withTenant(userCtx(who[k]), (tx) => discussionFor(tx, who[k].access, type, id));
const post = (k: string, type: DiscussionType, id: string, body: string) => postDiscussion(who[k], type, id, body);
const notes = (k: string) =>
	sql()<{ title: string; body: string; link: string }[]>`
		select title, body, link from notifications
		where membership_id = ${who[k].access.membershipId} and title = 'New message in a discussion' order by created_at`;
const resetLimits = async () =>
	(await redisReady()).del(...Object.values(who).map((m) => rkey('rl', 'chat-send', m.access.membershipId)));

async function member(t: Tenant, key: string, roleKeys: string[]) {
	const u = await createUser();
	await sql()`update users set name = ${`${key} person`} where id = ${u.id}`;
	const e = await one(sql()<{ id: string }[]>`
		insert into employees (tenant_id, code, full_name, employment_type, status, join_date)
		values (${t.id}, ${key}, ${`${key} person`}, 'full_time', 'active', '2024-01-01') returning id`);
	emp[key] = e;
	const mid = await withTenant(systemCtx(t.id), async (tx) => {
		const m = await addMember(tx, t.id, u.id, roleKeys);
		await tx.update(memberships).set({ employeeId: e }).where(eq(memberships.id, m));
		return m;
	});
	const { token } = await createSession(u.id, {});
	who[key] = {
		user: { userId: u.id, sessionId: sha256(token), totpEnabled: false },
		tenant: { id: t.id, slug: t.slug, name: t.slug },
		access: await loadAccess(t.id, { id: mid, status: 'active', employeeId: e })
	} as unknown as Member;
}

beforeAll(async () => {
	tenant = await createTenant('dsc');
	other = await createTenant('dscb');
	await withTenant(systemCtx(tenant.id), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	await withTenant(systemCtx(other.id), (tx) => seedTenant(tx, other.id, TEST_LOCALE));
	await member(tenant, 'own', ['owner']);
	await member(tenant, 'hr', ['hr_admin']);
	await member(tenant, 'it', ['it_asset_manager']);
	await member(tenant, 'rec', ['recruiter']);
	await member(tenant, 'rex', ['recruiter']);
	await member(tenant, 'fin', ['finance']);
	await member(tenant, 'ann', ['employee']);
	await member(tenant, 'bob', ['employee']);
	await member(other, 'xan', ['owner']);
	const t = tenant.id;
	const plain = await one(sql()<{ id: string }[]>`
		insert into ticket_categories (tenant_id, name, sla_hours) values (${t}, 'IT', 8) returning id`);
	const secret = await one(sql()<{ id: string }[]>`
		insert into ticket_categories (tenant_id, name, sla_hours, confidential) values (${t}, 'HR', 8, true) returning id`);
	rec.ticket = await one(sql()<{ id: string }[]>`
		insert into tickets (tenant_id, number, category_id, requester_employee_id, subject, description, sla_due_at,
			assignee_membership_id)
		values (${t}, 1, ${plain}, ${emp.ann}, 'Laptop broken', 'd', now(), ${who.it.access.membershipId}) returning id`);
	rec.secret = await one(sql()<{ id: string }[]>`
		insert into tickets (tenant_id, number, category_id, requester_employee_id, subject, description, sla_due_at)
		values (${t}, 2, ${secret}, ${emp.bob}, 'Grievance', 'd', now()) returning id`);
	rec.project = await one(sql()<{ id: string }[]>`
		insert into projects (tenant_id, code, name) values (${t}, 'APL', 'Apollo') returning id`);
	await sql()`insert into project_members (tenant_id, project_id, employee_id) values (${t}, ${rec.project}, ${emp.ann})`;
	rec.doomed = await one(sql()<{ id: string }[]>`
		insert into projects (tenant_id, code, name) values (${t}, 'DMD', 'Doomed') returning id`);
	const opening = await one(sql()<{ id: string }[]>`
		insert into job_openings (tenant_id, title) values (${t}, 'Engineer') returning id`);
	const stage = await one(sql()<{ id: string }[]>`
		insert into pipeline_stages (tenant_id, opening_id, name, sort_order) values (${t}, ${opening}, 'Applied', 1)
		returning id`);
	rec.candidate = await one(sql()<{ id: string }[]>`
		insert into candidates (tenant_id, opening_id, stage_id, full_name, email)
		values (${t}, ${opening}, ${stage}, 'Cara Candidate', 'cara@example.com') returning id`);
	rec.insider = await one(sql()<{ id: string }[]>`
		insert into candidates (tenant_id, opening_id, stage_id, full_name, email, employee_id)
		values (${t}, ${opening}, ${stage}, 'Rex Inside', 'rex@example.com', ${emp.rex}) returning id`);
	rec.expense = await one(sql()<{ id: string }[]>`
		insert into expense_claims (tenant_id, employee_id, title, status, total, submitted_by_user_id)
		values (${t}, ${emp.ann}, 'Taxi', 'submitted', 100, ${who.ann.user.userId}) returning id`);
	await modules(tenant, true);
	await modules(other, true);
	await resetLimits();
});

afterAll(async () => {
	await resetLimits();
	await closeRedis();
	await closePools();
});

describe('record discussions', () => {
	it('lets ticket handlers talk, keeps the requester and other tenants out, and pings the assignee', async () => {
		expect(await view('hr', 'ticket', rec.ticket)).toEqual({ recordId: rec.ticket, more: false, messages: [] });
		await post('hr', 'ticket', rec.ticket, '  Needs a new battery  ');
		const seen = await view('it', 'ticket', rec.ticket);
		expect(seen?.messages).toMatchObject([{ author: 'hr person', body: 'Needs a new battery', canRemove: false }]);
		expect(await notes('it')).toEqual([
			{
				title: 'New message in a discussion',
				body: 'Someone wrote in a discussion you follow.',
				link: `helpdesk/${rec.ticket}`
			}
		]);
		expect(await view('ann', 'ticket', rec.ticket)).toBeNull();
		expect(await code(post('ann', 'ticket', rec.ticket, 'hi'))).toBe('not_found');
		expect(await view('xan', 'ticket', rec.ticket)).toBeNull();
		expect(await code(post('xan', 'ticket', rec.ticket, 'hi'))).toBe('not_found');
		expect(await view('it', 'ticket', rec.secret)).toBeNull();
		expect(await view('hr', 'ticket', rec.secret)).not.toBeNull();
		await post('it', 'ticket', rec.ticket, 'Ordered one');
		expect((await notes('hr')).map((n) => n.link)).toEqual([`helpdesk/${rec.ticket}`]);
		expect(await notes('ann')).toEqual([]);
	});

	it('follows project visibility', async () => {
		await post('ann', 'project', rec.project, 'Kickoff on Monday');
		expect((await view('own', 'project', rec.project))?.messages.map((m) => m.body)).toEqual(['Kickoff on Monday']);
		expect(await view('bob', 'project', rec.project)).toBeNull();
		expect(await code(post('bob', 'project', rec.project, 'me too'))).toBe('not_found');
	});

	it('keeps hiring talk to recruiters and away from the candidate when they are staff', async () => {
		await post('rec', 'candidate', rec.candidate, 'Strong on systems design');
		expect((await view('rex', 'candidate', rec.candidate))?.messages).toHaveLength(1);
		expect(await view('ann', 'candidate', rec.candidate)).toBeNull();
		expect(await view('rex', 'candidate', rec.insider)).toBeNull();
		expect(await code(post('rex', 'candidate', rec.insider, 'pick me'))).toBe('not_found');
		expect(await view('rec', 'candidate', rec.insider)).not.toBeNull();
	});

	it('lets the claimant and approvers discuss an expense claim', async () => {
		await post('fin', 'expense', rec.expense, 'Please add the receipt');
		expect((await notes('ann')).map((n) => n.link)).toEqual([`expenses?discuss=${rec.expense}`]);
		expect((await view('ann', 'expense', rec.expense))?.messages.map((m) => m.body)).toEqual([
			'Please add the receipt'
		]);
		await post('ann', 'expense', rec.expense, 'Added');
		expect((await notes('fin')).map((n) => n.link)).toEqual([`expenses?discuss=${rec.expense}`]);
		expect(await view('bob', 'expense', rec.expense)).toBeNull();
		expect(await code(post('bob', 'expense', rec.expense, 'nosy'))).toBe('not_found');
	});

	it('validates input and lets authors remove only their own messages', async () => {
		expect(await code(post('hr', 'ticket', rec.ticket, ' \n '))).toBe('invalid: Write a message.');
		expect(await code(post('hr', 'ticket', rec.ticket, 'a\u001bb'))).toBe(
			'invalid: The message cannot contain control characters.'
		);
		expect(await code(post('hr', 'ticket', 'nope', 'hi'))).toBe('not_found');
		const [mine] = (await view('hr', 'ticket', rec.ticket))!.messages.filter((m) => m.mine);
		expect(await code(removeDiscussion(who.it, 'ticket', rec.ticket, mine.id))).toBe('forbidden');
		expect(await code(removeDiscussion(who.hr, 'project', rec.project, mine.id))).toBe('not_found');
		expect(await code(removeDiscussion(who.hr, 'ticket', rec.ticket, mine.id))).toBe('ok');
		expect(await code(removeDiscussion(who.hr, 'ticket', rec.ticket, mine.id))).toBe('ok');
		const after = (await view('it', 'ticket', rec.ticket))!.messages.find((m) => m.id === mine.id);
		expect(after).toMatchObject({ body: null, canRemove: false });
		const theirs = (await view('hr', 'ticket', rec.ticket))!.messages.find((m) => m.body === 'Ordered one')!;
		expect(theirs.canRemove).toBe(true);
		expect(await code(removeDiscussion(who.hr, 'ticket', rec.ticket, theirs.id))).toBe('ok');
		const [audit] = await sql()<{ n: number }[]>`
			select count(*)::int as n from audit_log where row_id = ${theirs.id} and event = 'chat.remove'`;
		expect(audit.n).toBe(1);
		expect(await code(removeDiscussion(who.hr, 'ticket', rec.ticket.toUpperCase(), theirs.id))).toBe('ok');
	});

	it('pings only people who can still open the record', async () => {
		await sql()`delete from notifications where tenant_id = ${tenant.id}`;
		await sql()`update tickets set assignee_membership_id = ${who.it.access.membershipId} where id = ${rec.secret}`;
		await post('own', 'ticket', rec.secret, 'Handle with care');
		expect(await notes('it')).toEqual([]);
		await post('hr', 'ticket', rec.secret, 'On it');
		expect((await notes('own')).map((n) => n.link)).toEqual([`helpdesk/${rec.secret}`]);
		await post('rex', 'candidate', rec.candidate, 'Agree');
		const roles = await sql()<{ id: string }[]>`
			select role_id as id from membership_roles where membership_id = ${who.rex.access.membershipId}`;
		await sql()`delete from membership_roles where membership_id = ${who.rex.access.membershipId}`;
		await post('rec', 'candidate', rec.candidate, 'Second round booked');
		expect(await notes('rex')).toEqual([]);
		await sql()`insert into membership_roles (tenant_id, membership_id, role_id)
			select ${tenant.id}, ${who.rex.access.membershipId}, unnest(${roles.map((r) => r.id)}::uuid[])`;
		await post('rec', 'candidate', rec.candidate, 'Offer next week');
		expect((await notes('rex')).map((n) => n.link)).toEqual([`recruitment/candidates/${rec.candidate}`]);
	});

	it('stays out of chat lists, chat routes and search', async () => {
		const [c] = await sql()<{ id: string }[]>`
			select id from chat_channels where tenant_id = ${tenant.id} and project_id = ${rec.project}`;
		expect(await code(channelPage(who.ann, c.id))).toBe('not_found');
		expect(await code(channelPage(who.own, c.id))).toBe('not_found');
		const home = await chatHome(who.ann, 'all');
		expect(JSON.stringify(home)).not.toContain(c.id);
		const hits = await withTenant(userCtx(who.ann), (tx) =>
			globalSearch(tx, { access: who.ann.access, active: true }, 'Kickoff')
		);
		expect(hits.filter((h) => h.kind === 'message')).toEqual([]);
	});

	it('shows removed people as former employees and is hidden while chat is off', async () => {
		await sql()`update memberships set status = 'disabled' where id = ${who.fin.access.membershipId}`;
		const first = (await view('ann', 'expense', rec.expense))!.messages[0];
		expect(first.author).toBe('Former employee');
		await sql()`update memberships set status = 'active' where id = ${who.fin.access.membershipId}`;
		await modules(tenant, false);
		expect(await view('ann', 'expense', rec.expense)).toBeNull();
		expect(await code(post('ann', 'expense', rec.expense, 'hi'))).toBe('not_found');
		await modules(tenant, true);
	});

	it('is deleted with its record', async () => {
		await post('own', 'project', rec.doomed, 'Closing this down');
		await post('rec', 'candidate', rec.insider, 'Internal move');
		const count = async () =>
			(
				await sql()<{ n: number }[]>`
					select count(*)::int as n from chat_messages m join chat_channels c on c.id = m.channel_id
					where c.project_id = ${rec.doomed} or c.candidate_id = ${rec.insider}`
			)[0].n;
		expect(await count()).toBe(2);
		await sql()`delete from projects where id = ${rec.doomed}`;
		await sql()`delete from candidates where id = ${rec.insider}`;
		expect(await count()).toBe(0);
		const [{ n }] = await sql()<{ n: number }[]>`
			select count(*)::int as n from chat_channels
			where source_key in (${`project:${rec.doomed}`}, ${`candidate:${rec.insider}`})`;
		expect(n).toBe(0);
	});
});
