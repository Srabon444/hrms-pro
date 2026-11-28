import { eq, sql as dsql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODULE_IDS, MODULES } from '../../src/lib/modules';
import { sha256 } from '../../src/lib/server/auth/crypto';
import { createSession } from '../../src/lib/server/auth/session';
import {
	addMembers,
	channelPage,
	chatAttachments,
	chatHome,
	createChannel,
	forgetChatters,
	joinChannel,
	leaveChannel,
	missedChannels,
	openDirect,
	reportMessage,
	seatedChannels,
	sendMessage,
	setMuted,
	syncTenantChat
} from '../../src/lib/server/chat';
import { closePools, ownerPool } from '../../src/lib/server/db';
import { memberships } from '../../src/lib/server/db/schema';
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
const dept: Record<string, string> = {};
let branch: string;
let project: string;
const sys = (t = tenant) => systemCtx(t.id);
const sql = () => ownerPool().sql;
const code = (p: Promise<unknown>) =>
	p
		.then(() => 'ok')
		.catch((e: { code?: string; issues?: { message: string }[] }) =>
			e.issues ? `invalid: ${e.issues[0].message}` : (e.code ?? String(e))
		);
const id = (k: string) => who[k].access.membershipId;
const turnOn = (t: Tenant) => saveModules(sys(t), [...MODULE_IDS.filter((m) => MODULES[m].on), 'chat']);
const sync = () => syncTenantChat(tenant.id, true);
const recent = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

async function member(t: Tenant, key: string, roleKeys: string[], department: string | null, joined = '2024-01-01') {
	const u = await createUser();
	await sql()`update users set name = ${`${key} person`} where id = ${u.id}`;
	const [e] = await sql()<{ id: string }[]>`
		insert into employees (tenant_id, code, full_name, employment_type, status, join_date, department_id)
		values (${t.id}, ${key}, ${`${key} person`}, 'full_time', 'active', ${joined}, ${department}) returning id`;
	emp[key] = e.id;
	const mid = await withTenant(sys(t), async (tx) => {
		const m = await addMember(tx, t.id, u.id, roleKeys);
		await tx.update(memberships).set({ employeeId: e.id }).where(eq(memberships.id, m));
		return m;
	});
	const { token } = await createSession(u.id, {});
	who[key] = {
		user: { userId: u.id, sessionId: sha256(token), totpEnabled: false },
		tenant: { id: t.id, slug: t.slug, name: t.slug },
		access: await loadAccess(t.id, { id: mid, status: 'active', employeeId: e.id })
	} as unknown as Member;
}

const channelOf = async (kind: string, sourceKey: string) => {
	const [row] = await sql()<{ id: string; archived_at: Date | null; name: string }[]>`
		select id, archived_at, name from chat_channels where tenant_id = ${tenant.id} and kind = ${kind}
			and source_key = ${sourceKey}`;
	return row;
};
const seats = async (channelId: string) =>
	(
		await sql()<{ membership_id: string; role: string }[]>`
			select membership_id, role from chat_members where channel_id = ${channelId}`
	)
		.map((r) => `${Object.keys(who).find((k) => id(k) === r.membership_id) ?? r.membership_id}:${r.role}`)
		.sort();
const notes = (membershipId: string) =>
	sql()<{ title: string; link: string | null }[]>`
		select title, link from notifications where membership_id = ${membershipId} and category = 'chat'
		order by created_at`;

const resetLimits = async () =>
	(await redisReady()).del(
		rkey('chat-sync', tenant.id),
		...Object.values(who).flatMap((m) =>
			['chat-send', 'chat-create', 'chat-report'].map((b) => rkey('rl', b, m.access.membershipId))
		)
	);

beforeAll(async () => {
	tenant = await createTenant('chat');
	other = await createTenant('chatb');
	await withTenant(sys(), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	await withTenant(sys(other), (tx) => seedTenant(tx, other.id, TEST_LOCALE));
	for (const d of ['Sales', 'Ops']) {
		const [row] = await sql()<{ id: string }[]>`
			insert into departments (tenant_id, name) values (${tenant.id}, ${d}) returning id`;
		dept[d] = row.id;
	}
	const [b] = await sql()<{ id: string }[]>`
		insert into branches (tenant_id, name) values (${tenant.id}, 'Dhaka') returning id`;
	branch = b.id;
	await member(tenant, 'hr', ['hr_admin'], null);
	await member(tenant, 'sam', [], dept.Sales);
	await member(tenant, 'sue', [], dept.Sales);
	await member(tenant, 'oli', [], dept.Ops);
	await member(tenant, 'new', [], dept.Ops, recent(10));
	await member(other, 'xan', ['owner'], null);
	await sql()`update employees set branch_id = ${branch} where id in ${sql()([emp.sam, emp.oli])}`;
	const [p] = await sql()<{ id: string }[]>`
		insert into projects (tenant_id, code, name) values (${tenant.id}, 'APOLLO', 'Apollo') returning id`;
	project = p.id;
	await sql()`insert into project_members (tenant_id, project_id, employee_id)
		values (${tenant.id}, ${project}, ${emp.sue}), (${tenant.id}, ${project}, ${emp.oli})`;
	await resetLimits();
});

afterAll(async () => {
	await resetLimits();
	await closeRedis();
	await closePools();
});

describe('chat', () => {
	it('stays off until the module is turned on', async () => {
		expect(await sync()).toBe(false);
		expect(await code(openDirect(who.sam, { membershipId: id('sue') }))).toBe('not_found');
		await turnOn(tenant);
		await turnOn(other);
		expect(await sync()).toBe(true);
	});

	it('keeps department, branch, project and new-joiner channels in step with HR data', async () => {
		const sales = await channelOf('department', dept.Sales);
		const ops = await channelOf('department', dept.Ops);
		expect(sales.name).toBe('Sales');
		expect(await seats(sales.id)).toEqual(['sam:member', 'sue:member']);
		expect(await seats(ops.id)).toEqual(['new:member', 'oli:member']);
		expect(await seats((await channelOf('branch', branch)).id)).toEqual(['oli:member', 'sam:member']);
		expect(await seats((await channelOf('project', project)).id)).toEqual(['oli:member', 'sue:member']);
		const joiners = await channelOf('onboarding', recent(10).slice(0, 7));
		expect(joiners.name).toMatch(/^Joined in \w+ \d{4}$/);
		expect(await seats(joiners.id)).toEqual(['hr:admin', 'new:member']);
		expect(await channelOf('onboarding', '2024-01')).toBeUndefined();

		await sql()`update employees set department_id = ${dept.Ops} where id = ${emp.sue}`;
		await sql()`update projects set status = 'closed' where id = ${project}`;
		await sql()`update departments set name = 'Field sales' where id = ${dept.Sales}`;
		await sync();
		await sync();
		expect(await seats(sales.id)).toEqual(['sam:member']);
		expect((await channelOf('department', dept.Sales)).name).toBe('Field sales');
		expect(await seats(ops.id)).toEqual(['new:member', 'oli:member', 'sue:member']);
		const closed = await channelOf('project', project);
		expect(closed.archived_at).not.toBeNull();
		expect(await seats(closed.id)).toEqual(['oli:member', 'sue:member']);
		expect(await channelPage(who.sue, closed.id, null)).toMatchObject({ member: true, canWrite: false });
		expect((await chatHome(who.sue, null)).channels.find((c) => c.id === closed.id)?.archived).toBe(true);

		await sql()`update projects set status = 'active' where id = ${project}`;
		await sql()`update employees set department_id = ${dept.Sales} where id = ${emp.sue}`;
		await sync();
		expect((await channelOf('project', project)).archived_at).toBeNull();
		expect(await seats(sales.id)).toEqual(['sam:member', 'sue:member']);
	});

	it('cannot leave a synced channel, and drops people whose access ends', async () => {
		const sales = await channelOf('department', dept.Sales);
		expect(await code(leaveChannel(who.sam, sales.id))).toBe('forbidden');
		await sql()`update memberships set status = 'disabled' where id = ${id('sue')}`;
		try {
			await sync();
			expect(await seats(sales.id)).toEqual(['sam:member']);
			expect(await code(sendMessage(who.sue, sales.id, { body: 'hi', mentions: [] }))).toBe('forbidden');
		} finally {
			await sql()`update memberships set status = 'active' where id = ${id('sue')}`;
			await sync();
		}
	});

	it('takes access away the moment HR data changes, before the next rebuild', async () => {
		const ops = (await channelOf('department', dept.Ops)).id;
		await sendMessage(who.oli, ops, { body: 'ops budget draft', mentions: [] });
		const [msg] = await sql()<{ id: string }[]>`
			select id from chat_messages where channel_id = ${ops} and body = 'ops budget draft'`;
		const find = (m: Member) =>
			withTenant(userCtx(m), (tx) => globalSearch(tx, { access: m.access, active: true }, 'ops budget draft'));
		await sql()`update employees set department_id = ${dept.Sales} where id = ${emp.oli}`;
		try {
			expect(await code(channelPage(who.oli, ops, null))).toBe('not_found');
			expect(await code(sendMessage(who.oli, ops, { body: 'still here', mentions: [] }))).toBe('not_found');
			expect((await find(who.oli)).filter((h) => h.kind === 'message')).toHaveLength(0);
			expect(await withTenant(userCtx(who.oli), (tx) => chatAttachments.canRead(tx, who.oli.access, msg.id))).toBe(
				false
			);
			expect((await chatHome(who.oli, null)).channels.some((c) => c.id === ops)).toBe(false);
		} finally {
			await sql()`update employees set department_id = ${dept.Ops} where id = ${emp.oli}`;
		}
		expect((await find(who.oli)).filter((h) => h.kind === 'message')).toHaveLength(1);
	});

	it('makes a direct message read only while the other person has no access, and restores it after', async () => {
		const dm = await openDirect(who.oli, { membershipId: id('sue') });
		await sql()`update memberships set status = 'disabled' where id = ${id('sue')}`;
		try {
			await sync();
			expect(await code(sendMessage(who.oli, dm, { body: 'anyone there', mentions: [] }))).toBe('archived');
			expect(await channelPage(who.oli, dm, null)).toMatchObject({
				canWrite: false,
				channel: { name: 'Former employee' }
			});
		} finally {
			await sql()`update memberships set status = 'active' where id = ${id('sue')}`;
		}
		await sync();
		expect(await seats(dm)).toEqual(['oli:member', 'sue:member']);
		expect((await chatHome(who.sue, 'direct')).channels.some((c) => c.id === dm)).toBe(true);
	});

	it('opens one direct conversation per pair and refuses bad partners', async () => {
		const dm = await openDirect(who.sam, { membershipId: id('sue') });
		expect(await openDirect(who.sue, { membershipId: id('sam') })).toBe(dm);
		expect(await code(openDirect(who.sam, { membershipId: id('sam') }))).toBe('invalid_member');
		expect(await code(openDirect(who.sam, { membershipId: id('xan') }))).toBe('invalid_member');
		expect(await code(openDirect(who.sam, { membershipId: 'nope' }))).toBe('invalid: Pick a person.');
		expect(await openDirect(who.sam, { membershipId: id('sue').toUpperCase() })).toBe(dm);
		expect(await code(channelPage(who.oli, dm, null))).toBe('not_found');
		expect(await code(channelPage(who.xan, dm, null))).toBe('not_found');
		expect(await code(sendMessage(who.oli, dm, { body: 'hi', mentions: [] }))).toBe('not_found');
		const page = await channelPage(who.sam, dm, null);
		expect(page.channel.name).toBe('sue person');
		expect(page.canLeave).toBe(false);
		expect(page.memberCount).toBe(2);
	});

	it('creates groups and channels with their access rules', async () => {
		expect(await code(createChannel(who.sam, { kind: 'group', name: 'Lunch', members: [] }))).toBe('invalid_member');
		expect(await code(createChannel(who.sam, { kind: 'group', name: 'Lunch', members: [id('xan')] }))).toBe(
			'invalid_member'
		);
		expect(await code(createChannel(who.sam, { kind: 'dm' as 'group', name: 'x', members: [] }))).toBe(
			'invalid: Pick a kind of conversation.'
		);
		for (const name of ['a\u0007b', 'a\nb', 'a\tb', 'Random\u200b', 'x\u202ey'])
			expect(await code(createChannel(who.sam, { kind: 'public', name, members: [] }))).toBe(
				'invalid: The name cannot contain line breaks, tabs or invisible characters.'
			);
		const pub = await createChannel(who.sam, { kind: 'public', name: 'Random', members: [] });
		expect(await code(createChannel(who.oli, { kind: 'private', name: 'random', members: [] }))).toBe('name_taken');
		const priv = await createChannel(who.sam, { kind: 'private', name: 'Secret', members: [id('sue')] });
		expect(await seats(priv)).toEqual(['sam:admin', 'sue:member']);

		await sendMessage(who.sam, pub, { body: 'hello all', mentions: [] });
		const peek = await channelPage(who.oli, pub, null);
		expect(peek).toMatchObject({ member: false, canWrite: false });
		expect(peek.messages.map((x) => x.body)).toEqual(['hello all']);
		expect(await code(sendMessage(who.oli, pub, { body: 'x', mentions: [] }))).toBe('forbidden');
		await joinChannel(who.oli, pub);
		await sendMessage(who.oli, pub, { body: 'hi', mentions: [] });
		await leaveChannel(who.oli, pub);
		expect(await seats(pub)).toEqual(['sam:admin']);

		await sendMessage(who.sam, priv, { body: 'before oli', mentions: [] });
		expect(await code(channelPage(who.oli, priv, null))).toBe('not_found');
		expect(await code(joinChannel(who.oli, priv))).toBe('not_found');
		expect(await code(addMembers(who.sue, priv, { members: [id('oli')] }))).toBe('forbidden');
		await addMembers(who.sam, priv, { members: [id('oli')] });
		await sendMessage(who.sam, priv, { body: 'after oli', mentions: [] });
		expect((await channelPage(who.oli, priv, null)).messages.map((x) => x.body)).toEqual(['after oli']);
		expect((await channelPage(who.sue, priv, null)).messages.map((x) => x.body)).toEqual(['before oli', 'after oli']);
	});

	it('sends messages, notifies mentions and counts unread', async () => {
		const ops = (await channelOf('department', dept.Ops)).id;
		await chatHome(who.new, null);
		await channelPage(who.new, ops, null);
		expect(await code(sendMessage(who.oli, ops, { body: '  \r\n ', mentions: [] }))).toBe('invalid: Write a message.');
		expect(await code(sendMessage(who.oli, ops, { body: 'a\u0000b', mentions: [] }))).toBe(
			'invalid: The message cannot contain control characters.'
		);
		expect(await code(sendMessage(who.oli, ops, { body: 'x'.repeat(4001), mentions: [] }))).toBe(
			'invalid: Keep the message under 4000 characters.'
		);
		expect(await code(sendMessage(who.oli, ops, { body: 'x', mentions: [id('sam')] }))).toBe('invalid_mention');
		expect(await code(sendMessage(who.oli, ops, { body: 'x', mentions: [id('oli')] }))).toBe('invalid_mention');
		expect(await code(sendMessage(who.oli, ops, { body: 'x', mentions: [id('oli').toUpperCase()] }))).toBe(
			'invalid_mention'
		);
		expect(await code(sendMessage(who.oli, ops, { body: '\u200b\u200b', mentions: [] }))).toBe(
			'invalid: Write a message.'
		);
		expect(await code(sendMessage(who.oli, ops, { body: 'x\u202ey', mentions: [] }))).toBe(
			'invalid: The message cannot contain control characters.'
		);
		await sendMessage(who.oli, ops, { body: 'line one\r\nline two', mentions: [id('new'), id('new')] });
		await sendMessage(who.oli, ops, { body: 'again', mentions: [] });
		expect(await notes(id('new'))).toEqual([{ title: 'You were mentioned in Ops', link: `chat/${ops}` }]);

		const home = await chatHome(who.new, 'unread');
		expect(home.channels.map((c) => [c.name, c.unread])).toEqual([['Ops', 2]]);
		expect(home.unread).toBe(2);
		await setMuted(who.new, ops, true);
		expect((await chatHome(who.new, null)).unread).toBe(0);
		await setMuted(who.new, ops, false);
		const page = await channelPage(who.new, ops, null);
		expect(page.messages.slice(-2).map((x) => x.body)).toEqual(['line one\nline two', 'again']);
		expect(page.messages.at(-2)?.mentions).toEqual(['new person']);
		expect((await chatHome(who.new, 'unread')).channels).toEqual([]);
		expect((await chatHome(who.oli, 'unread')).channels.find((c) => c.id === ops)).toBeUndefined();
		expect((await chatHome(who.new, 'direct')).channels.every((c) => ['dm', 'group'].includes(c.kind))).toBe(true);
	});

	it('pages older messages with a cursor', async () => {
		const g = await createChannel(who.sue, { kind: 'group', name: 'Pager', members: [id('sam')] });
		await withTenant(sys(), (tx) =>
			tx.execute(dsql`insert into chat_messages (tenant_id, channel_id, author_membership_id, body, created_at)
				select ${tenant.id}, ${g}, ${id('sam')}, 'm' || n, now() - make_interval(secs => 200 - n)
				from generate_series(1, 120) n`)
		);
		await sql()`update chat_members set created_at = now() - interval '1 hour' where channel_id = ${g}`;
		const first = await channelPage(who.sue, g, null);
		expect(first.messages).toHaveLength(50);
		expect(first.messages.at(-1)?.body).toBe('m120');
		expect(first.more).toBe(true);
		const second = await channelPage(who.sue, g, first.oldest);
		expect(second.messages[0].body).toBe('m21');
		const third = await channelPage(who.sue, g, second.oldest);
		expect(third.messages.map((x) => x.body)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i + 1}`));
		expect(third.more).toBe(false);
		expect((await channelPage(who.sue, g, 'garbage')).messages).toHaveLength(50);
	});

	it('limits how fast one person sends', async () => {
		const dm = await openDirect(who.oli, { membershipId: id('new') });
		await (await redisReady()).del(rkey('rl', 'chat-send', id('oli')));
		const tries = await Promise.all(
			Array.from({ length: 31 }, (_, i) => code(sendMessage(who.oli, dm, { body: `n${i}`, mentions: [] })))
		);
		expect(tries.filter((t) => t === 'rate_limited')).toHaveLength(1);
		await (await redisReady()).del(rkey('rl', 'chat-send', id('oli')));
	});

	it('reports messages to HR and records it', async () => {
		const sales = (await channelOf('department', dept.Sales)).id;
		await sendMessage(who.sam, sales, { body: 'rude words', mentions: [] });
		const [msg] = await sql()<{ id: string }[]>`
			select id from chat_messages where channel_id = ${sales} order by created_at desc limit 1`;
		expect(await code(reportMessage(who.sam, sales, msg.id))).toBe('forbidden');
		expect(await code(reportMessage(who.oli, sales, msg.id))).toBe('not_found');
		const before = (await notes(id('hr'))).length;
		await reportMessage(who.sue, sales, msg.id);
		await reportMessage(who.sue, sales, msg.id.toUpperCase());
		expect((await notes(id('hr'))).length - before).toBe(1);
		expect((await notes(id('hr'))).map((n) => n.title)).toContain('A chat message was reported');
		const audit = await sql()<{ details: Record<string, string> }[]>`
			select new_values as details from audit_log where row_id = ${msg.id} and event = 'chat.report'`;
		expect(audit.map((a) => a.details)).toEqual([{ channel: sales, excerpt: 'rude words' }]);
	});

	it('only lets readers of the conversation open its files and search its messages', async () => {
		const priv = (
			await sql()<{ id: string }[]>`
			select id from chat_channels where tenant_id = ${tenant.id} and name = 'Secret'`
		)[0].id;
		const [msg] = await sql()<{ id: string }[]>`
			select id from chat_messages where channel_id = ${priv} and body = 'before oli'`;
		const can = (m: Member) => withTenant(userCtx(m), (tx) => chatAttachments.canRead(tx, m.access, msg.id));
		expect(await can(who.sue)).toBe(true);
		expect(await can(who.oli)).toBe(false);
		expect(await can(who.new)).toBe(false);
		const find = (m: Member, q: string) =>
			withTenant(userCtx(m), (tx) => globalSearch(tx, { access: m.access, active: true }, q));
		expect((await find(who.sue, 'before oli')).filter((h) => h.kind === 'message')).toHaveLength(1);
		expect((await find(who.oli, 'before oli')).filter((h) => h.kind === 'message')).toHaveLength(0);
		expect((await find(who.xan, 'before oli')).filter((h) => h.kind === 'message')).toHaveLength(0);
		expect((await find(who.oli, 'after oli')).filter((h) => h.kind === 'message')).toHaveLength(1);
	});

	it('forgets people whose access has ended', async () => {
		const ops = (await channelOf('department', dept.Ops)).id;
		await withTenant(sys(), (tx) => forgetChatters(tx, [id('new')]));
		const [row] = await sql()<{ n: number }[]>`
			select count(*)::int as n from chat_messages where tenant_id = ${tenant.id}
				and (author_membership_id = ${id('new')} or ${id('new')}::uuid = any(mentions))`;
		expect(row.n).toBe(0);
		expect((await seats(ops)).some((s) => s.startsWith('new:'))).toBe(false);
		const page = await channelPage(who.oli, ops, null);
		expect(page.messages.find((x) => x.body === 'line one\nline two')?.mentions).toEqual([]);
	});

	it('syncs a large tenant set-based within the time budget', async () => {
		const big = await createTenant('chat3');
		await sql()`update tenants set status = 'suspended' where id = ${big.id}`;
		await withTenant(sys(big), (tx) => seedTenant(tx, big.id, TEST_LOCALE));
		await turnOn(big);
		await sql()`analyze`;
		await withTenant(sys(big), (tx) =>
			tx.execute(dsql`
				with d as (insert into departments (tenant_id, name)
					select ${big.id}, 'D' || n from generate_series(1, 40) n returning id),
				ds as (select array_agg(id) as ids from d)
				insert into employees (tenant_id, code, full_name, join_date, status, department_id)
				select ${big.id}, 'C' || n, 'Bulk ' || n, '2020-01-01', 'active', ds.ids[1 + n % 40]
				from generate_series(1, 13200) n, ds`)
		);
		await sql()`insert into users (email, password_hash, name)
			select 'chat3-' || n || '-' || ${big.id} || '@test.local', 'x', 'Bulk ' || n from generate_series(1, 13200) n`;
		await sql()`insert into memberships (tenant_id, user_id, employee_id)
			select ${big.id}, u.id, e.id from employees e
			join users u on u.email = 'chat3-' || substr(e.code, 2) || '-' || ${big.id} || '@test.local'
			where e.tenant_id = ${big.id}`;
		const started = Date.now();
		expect(await syncTenantChat(big.id, true)).toBe(true);
		expect(await syncTenantChat(big.id, true)).toBe(true);
		const elapsed = Date.now() - started;
		const [{ n }] = await sql()<
			{ n: number }[]
		>`select count(*)::int as n from chat_members where tenant_id = ${big.id}`;
		expect(n).toBe(13200);
		expect(elapsed).toBeLessThan(30_000);
		const ids = (await sql()<{ id: string }[]>`select id from memberships where tenant_id = ${big.id}`).map(
			(r) => r.id
		);
		const seatsFrom = Date.now();
		const seated = await withTenant(sys(big), (tx) => seatedChannels(tx, ids));
		expect(seated.size).toBe(13200);
		expect(Date.now() - seatsFrom).toBeLessThan(5_000);
		await sql()`insert into chat_messages (tenant_id, channel_id, body, created_at)
			select ${big.id}, c.id, 'bulk', now() - (n % 72000) * interval '1 second'
			from chat_channels c, generate_series(1, 7500) n where c.tenant_id = ${big.id} and c.kind = 'department'`;
		const since = new Date(Date.now() - 86_400_000);
		const replayFrom = Date.now();
		const replayed = await withTenant(sys(big), (tx) =>
			ids
				.slice(0, 20)
				.reduce<Promise<number[]>>(
					(prior, mid) => prior.then(async (out) => [...out, (await missedChannels(tx, mid, since)).length]),
					Promise.resolve([])
				)
		);
		expect(replayed).toEqual(Array(20).fill(1));
		expect(Date.now() - replayFrom).toBeLessThan(1_000);
	}, 90_000);
});
