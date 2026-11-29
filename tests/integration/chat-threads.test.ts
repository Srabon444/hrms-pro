import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODULE_IDS, MODULES } from '../../src/lib/modules';
import { sha256 } from '../../src/lib/server/auth/crypto';
import { createSession } from '../../src/lib/server/auth/session';
import {
	channelPage,
	chatHome,
	createChannel,
	editMessage,
	forgetChatters,
	joinChannel,
	openDirect,
	reactMessage,
	removeMessage,
	reportMessage,
	sendMessage,
	syncTenantChat
} from '../../src/lib/server/chat';
import {
	decideExport,
	exportFile,
	exportsPage,
	reportQueue,
	requestExport,
	resolveReport
} from '../../src/lib/server/chat-compliance';
import { closePools, ownerPool } from '../../src/lib/server/db';
import { memberships } from '../../src/lib/server/db/schema';
import { saveModules } from '../../src/lib/server/modules';
import { addMember, seedTenant } from '../../src/lib/server/platform/tenants';
import { tenantToday } from '../../src/lib/server/lifecycle';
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
const dept: Record<string, string> = {};
const sql = () => ownerPool().sql;
const id = (k: string) => who[k].access.membershipId;
const code = (p: Promise<unknown>) =>
	p
		.then(() => 'ok')
		.catch((e: { code?: string; issues?: { message: string }[] }) =>
			e.issues ? `invalid: ${e.issues[0].message}` : (e.code ?? String(e))
		);
const turnOn = (t: Tenant) => saveModules(systemCtx(t.id), [...MODULE_IDS.filter((m) => MODULES[m].on), 'chat']);
const latest = async (channelId: string) => {
	const [row] = await sql()<{ id: string }[]>`
		select id from chat_messages where channel_id = ${channelId} order by created_at desc, id desc limit 1`;
	return row.id;
};
const say = async (k: string, channelId: string, body: string, parent?: string) => {
	await sendMessage(who[k], channelId, { body, mentions: [], parent });
	return latest(channelId);
};
const notes = (k: string) =>
	sql()<{ title: string; link: string | null }[]>`
		select title, link from notifications where membership_id = ${id(k)} and category = 'chat' order by created_at`;
const audits = (rowId: string, event: string) =>
	sql()<{ details: Record<string, string> | null }[]>`
		select new_values as details from audit_log where row_id = ${rowId} and event = ${event}`;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const resetLimits = async () =>
	(await redisReady()).del(
		...Object.values(who).flatMap((m) =>
			['chat-send', 'chat-create', 'chat-report', 'chat-react', 'chat-export', 'chat-edit'].map((b) =>
				rkey('rl', b, m.access.membershipId)
			)
		)
	);

async function member(t: Tenant, key: string, roleKeys: string[], department: string | null) {
	const u = await createUser();
	await sql()`update users set name = ${`${key} person`} where id = ${u.id}`;
	const [e] = await sql()<{ id: string }[]>`
		insert into employees (tenant_id, code, full_name, employment_type, status, join_date, department_id)
		values (${t.id}, ${key}, ${`${key} person`}, 'full_time', 'active', '2024-01-01', ${department}) returning id`;
	const mid = await withTenant(systemCtx(t.id), async (tx) => {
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

let sales: string;
let pub: string;
let priv: string;
let dm: string;

beforeAll(async () => {
	tenant = await createTenant('thr');
	other = await createTenant('thrb');
	await withTenant(systemCtx(tenant.id), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	await withTenant(systemCtx(other.id), (tx) => seedTenant(tx, other.id, TEST_LOCALE));
	for (const d of ['Sales', 'Ops']) {
		const [row] = await sql()<{ id: string }[]>`
			insert into departments (tenant_id, name) values (${tenant.id}, ${d}) returning id`;
		dept[d] = row.id;
	}
	const [role] = await sql()<{ id: string }[]>`
		insert into roles (tenant_id, key, name) values (${tenant.id}, 'compliance', 'Compliance') returning id`;
	await sql()`insert into role_permissions (tenant_id, role_id, permission, scope)
		values (${tenant.id}, ${role.id}, 'chat.export', 'all')`;
	await member(tenant, 'own', ['owner'], null);
	await member(tenant, 'hr', ['hr_admin'], null);
	await member(tenant, 'cmp', ['compliance'], null);
	await member(tenant, 'ann', [], dept.Sales);
	await member(tenant, 'bob', [], dept.Sales);
	await member(tenant, 'cat', [], dept.Ops);
	await member(other, 'xan', ['owner'], null);
	await turnOn(tenant);
	await turnOn(other);
	await syncTenantChat(tenant.id, true);
	await resetLimits();
	const [s] = await sql()<{ id: string }[]>`
		select id from chat_channels where tenant_id = ${tenant.id} and kind = 'department' and source_key = ${dept.Sales}`;
	sales = s.id;
	pub = await createChannel(who.ann, { kind: 'public', name: 'Town square', members: [id('bob')] });
	priv = await createChannel(who.ann, { kind: 'private', name: 'Planning', members: [id('bob')] });
	dm = await openDirect(who.ann, { membershipId: id('cat') });
});

afterAll(async () => {
	await resetLimits();
	await closeRedis();
	await closePools();
});

describe('chat threads', () => {
	it('keeps replies in the thread and counts them on the parent', async () => {
		const root = await say('ann', sales, 'Who has the Q4 deck?');
		const reply = await say('bob', sales, 'I do', root);
		await say('ann', sales, 'Thanks', root);
		const page = await channelPage(who.bob, sales);
		expect(page.messages.map((x) => x.body)).toEqual(['Who has the Q4 deck?']);
		expect(page.messages[0]).toMatchObject({ replies: 2 });
		expect(page.messages[0].lastReply).toBeInstanceOf(Date);
		const thread = await channelPage(who.bob, sales, { thread: root });
		expect(thread.thread?.parent.body).toBe('Who has the Q4 deck?');
		expect(thread.thread?.replies.map((x) => x.body)).toEqual(['I do', 'Thanks']);
		expect((await channelPage(who.bob, sales, { thread: reply })).thread).toBeNull();
		expect((await channelPage(who.bob, sales, { thread: 'nope' })).thread).toBeNull();
		expect(await code(say('ann', sales, 'nested', reply))).toBe('not_found');
		expect(await code(say('ann', pub, 'wrong channel', root))).toBe('not_found');
		expect(await code(say('ann', sales, 'bad', 'not-a-uuid'))).toMatch(/^invalid/);
	});

	it('counts replies on a thread parent that is older than the loaded page', async () => {
		const root = await say('ann', pub, 'Old question');
		await say('bob', pub, 'one', root);
		await say('bob', pub, 'two', root);
		await sql()`update chat_messages set created_at = now() - interval '1 hour' where id = ${root}`;
		await sql()`insert into chat_messages (tenant_id, channel_id, author_membership_id, body)
			select ${tenant.id}, ${pub}, ${id('ann')}, 'filler ' || g from generate_series(1, 55) g`;
		const page = await channelPage(who.ann, pub, { thread: root });
		expect(page.thread?.parent).toMatchObject({ body: 'Old question', replies: 2 });
	});

	it('tells the parent author about a reply, once, with a link to the thread', async () => {
		const root = await say('ann', sales, 'Lunch at one?');
		const before = (await notes('ann')).length;
		await say('bob', sales, 'Yes', root);
		await sendMessage(who.bob, sales, { body: 'Ann?', mentions: [id('ann')], parent: root });
		await say('ann', sales, 'Great', root);
		const fresh = (await notes('ann')).slice(before);
		expect(fresh.map((n) => n.title)).toEqual([
			'Someone replied to your message in Sales',
			'You were mentioned in Sales'
		]);
		expect(fresh.every((n) => n.link === `chat/${sales}?thread=${root}`)).toBe(true);
	});

	it('hides threads that started before a newcomer joined a private channel', async () => {
		const root = await say('ann', priv, 'Before cat');
		await sql()`update chat_messages set created_at = ${ago(5)} where id = ${root}`;
		await sql()`update chat_members set created_at = ${ago(10)} where channel_id = ${priv}`;
		await sql()`insert into chat_members (tenant_id, channel_id, membership_id) values (${tenant.id}, ${priv}, ${id('cat')})`;
		expect((await channelPage(who.cat, priv, { thread: root })).thread).toBeNull();
		expect(await code(say('cat', priv, 'sneaky', root))).toBe('not_found');
		expect(await code(reactMessage(who.cat, priv, { messageId: root, emoji: '👍' }))).toBe('not_found');
		const before = (await chatHome(who.cat, null)).channels.find((c) => c.id === priv)?.unread;
		const late = await say('bob', priv, 'quokkareply after cat joined', root);
		expect((await chatHome(who.cat, null)).channels.find((c) => c.id === priv)?.unread).toBe(before);
		const found = await withTenant(userCtx(who.cat), (tx) =>
			globalSearch(tx, { access: who.cat.access, active: true }, 'quokkareply')
		);
		expect(found.filter((r) => r.kind === 'message')).toEqual([]);
		expect(await code(reactMessage(who.cat, priv, { messageId: late, emoji: '👍' }))).toBe('not_found');
		expect(await code(reportMessage(who.cat, priv, late))).toBe('not_found');
		const fresh = await say('ann', priv, 'After cat');
		await say('bob', priv, 'reply cat can see', fresh);
		expect((await channelPage(who.cat, priv, { thread: fresh })).thread?.replies.map((x) => x.body)).toEqual([
			'reply cat can see'
		]);
		await sql()`delete from chat_members where channel_id = ${priv} and membership_id = ${id('cat')}`;
	});

	it('links search results for replies to their thread', async () => {
		const root = await say('ann', sales, 'Parent for search');
		await say('bob', sales, 'zebracorn reply', root);
		const found = await withTenant(userCtx(who.ann), (tx) =>
			globalSearch(tx, { access: who.ann.access, active: true }, 'zebracorn')
		);
		expect(found.find((r) => r.kind === 'message')?.href).toBe(`chat/${sales}?thread=${root}`);
	});
});

describe('chat reactions', () => {
	it('toggles a fixed set of reactions for people in the conversation', async () => {
		const msg = await say('ann', pub, 'Ship it');
		await reactMessage(who.bob, pub, { messageId: msg, emoji: '🎉' });
		await reactMessage(who.ann, pub, { messageId: msg, emoji: '🎉' });
		await reactMessage(who.ann, pub, { messageId: msg.toUpperCase(), emoji: '👍' });
		const shown = (await channelPage(who.ann, pub)).messages.find((x) => x.id === msg);
		expect(shown?.reactions).toEqual([
			{ emoji: '👍', count: 1, mine: true },
			{ emoji: '🎉', count: 2, mine: true }
		]);
		await reactMessage(who.ann, pub, { messageId: msg, emoji: '🎉' });
		expect((await channelPage(who.bob, pub)).messages.find((x) => x.id === msg)?.reactions).toEqual([
			{ emoji: '👍', count: 1, mine: false },
			{ emoji: '🎉', count: 1, mine: true }
		]);
		expect(await code(reactMessage(who.ann, pub, { messageId: msg, emoji: '💩' }))).toMatch(/^invalid/);
		expect(await code(reactMessage(who.cat, pub, { messageId: msg, emoji: '👍' }))).toBe('forbidden');
		expect(await code(reactMessage(who.xan, pub, { messageId: msg, emoji: '👍' }))).toBe('not_found');
		expect(await code(reactMessage(who.ann, sales, { messageId: msg, emoji: '👍' }))).toBe('not_found');
	});

	it('drops reactions of people whose chat history is forgotten', async () => {
		const msg = await say('ann', sales, 'Forget me');
		await reactMessage(who.bob, sales, { messageId: msg, emoji: '❤️' });
		await withTenant(systemCtx(tenant.id), (tx) => forgetChatters(tx, [id('bob')]));
		const [{ n }] = await sql()<{ n: number }[]>`
			select count(*)::int as n from chat_reactions where membership_id = ${id('bob')}`;
		expect(n).toBe(0);
		await syncTenantChat(tenant.id, true);
		await joinChannel(who.bob, pub);
		await sql()`insert into chat_members (tenant_id, channel_id, membership_id)
			values (${tenant.id}, ${priv}, ${id('bob')}) on conflict do nothing`;
		await sql()`insert into chat_members (tenant_id, channel_id, membership_id)
			values (${tenant.id}, ${pub}, ${id('bob')}) on conflict do nothing`;
	});
});

describe('chat edit and remove', () => {
	it('lets authors edit for 15 minutes and keeps the first version', async () => {
		const msg = await say('ann', sales, 'Meeting at 3');
		expect((await channelPage(who.ann, sales)).messages.find((x) => x.id === msg)?.canEdit).toBe(true);
		expect((await channelPage(who.bob, sales)).messages.find((x) => x.id === msg)?.canEdit).toBe(false);
		await editMessage(who.ann, sales, { messageId: msg, body: 'Meeting at 4' });
		await editMessage(who.ann, sales, { messageId: msg, body: 'Meeting at 5' });
		const [row] = await sql()<{ body: string; original_body: string; edited_at: Date }[]>`
			select body, original_body, edited_at from chat_messages where id = ${msg}`;
		expect(row).toMatchObject({ body: 'Meeting at 5', original_body: 'Meeting at 3' });
		expect(row.edited_at).not.toBeNull();
		expect((await channelPage(who.bob, sales)).messages.find((x) => x.id === msg)).toMatchObject({
			body: 'Meeting at 5',
			edited: true
		});
		expect(await code(editMessage(who.bob, sales, { messageId: msg, body: 'hijack' }))).toBe('forbidden');
		expect(await code(editMessage(who.ann, sales, { messageId: msg, body: '   ' }))).toMatch(/^invalid/);
		expect(await code(editMessage(who.ann, sales, { messageId: msg, body: 'x'.repeat(4001) }))).toMatch(/^invalid/);
		const tries = await [...Array(30).keys()].reduce<Promise<string[]>>(
			(prior, n) =>
				prior.then(async (list) => [
					...list,
					await code(editMessage(who.ann, sales, { messageId: msg, body: `Meeting at ${n}` }))
				]),
			Promise.resolve([])
		);
		expect(tries.filter((t) => t === 'rate_limited').length).toBeGreaterThan(0);
		await (await redisReady()).del(rkey('rl', 'chat-edit', id('ann')));
		await sql()`update chat_messages set created_at = ${ago(16)} where id = ${msg}`;
		expect(await code(editMessage(who.ann, sales, { messageId: msg, body: 'Too late' }))).toBe('too_late');
		expect((await channelPage(who.ann, sales)).messages.find((x) => x.id === msg)?.canEdit).toBe(false);
	});

	it('lets authors, channel admins and moderators remove messages, and audits removals by others', async () => {
		const own = await say('bob', pub, 'oops');
		await removeMessage(who.bob, pub, own);
		expect(await audits(own, 'chat.remove')).toEqual([]);
		expect((await channelPage(who.ann, pub)).messages.find((x) => x.id === own)).toMatchObject({
			body: null,
			canRemove: false,
			reactions: []
		});
		expect(await code(editMessage(who.bob, pub, { messageId: own, body: 'back' }))).toBe('removed');
		expect(await code(reactMessage(who.ann, pub, { messageId: own, emoji: '👍' }))).toBe('removed');
		expect(await code(say('ann', pub, 'reply', own))).toBe('removed');

		const bad = await say('bob', pub, 'spam spam');
		expect(await code(removeMessage(who.cat, pub, bad))).toBe('forbidden');
		expect((await channelPage(who.ann, pub)).messages.find((x) => x.id === bad)?.canRemove).toBe(true);
		await removeMessage(who.ann, pub, bad);
		expect(await audits(bad, 'chat.remove')).toEqual([{ details: { channel: pub } }]);

		const loud = await say('ann', pub, 'loud');
		expect((await channelPage(who.hr, pub)).messages.find((x) => x.id === loud)?.canRemove).toBe(true);
		await removeMessage(who.hr, pub, loud);
		const [row] = await sql()<{ deleted_by_user_id: string }[]>`
			select deleted_by_user_id from chat_messages where id = ${loud}`;
		expect(row.deleted_by_user_id).toBe(who.hr.user.userId);

		const secret = await say('ann', dm, 'between us');
		expect(await code(removeMessage(who.hr, dm, secret))).toBe('not_found');
		expect(await code(removeMessage(who.cat, dm, secret))).toBe('forbidden');
		const team = await say('bob', sales, 'in sales');
		expect(await code(removeMessage(who.ann, sales, team))).toBe('forbidden');
		expect(await code(removeMessage(who.xan, pub, loud))).toBe('not_found');
	});
});

describe('chat reports', () => {
	it('queues reports for moderators, who see only the reported message', async () => {
		const secret = await say('cat', dm, 'nasty words');
		await reportMessage(who.ann, dm, secret);
		await reportMessage(who.ann, dm, secret);
		const [{ n }] = await sql()<
			{ n: number }[]
		>`select count(*)::int as n from chat_reports where message_id = ${secret}`;
		expect(n).toBe(1);
		expect((await notes('hr')).at(-1)).toMatchObject({ title: 'A chat message was reported', link: 'chat/reports' });
		const queue = await reportQueue(who.hr);
		expect(queue.reports.find((r) => r.id === secret)).toMatchObject({
			where: 'Direct message',
			private: true,
			author: 'cat person',
			body: 'nasty words',
			reports: 1,
			removed: false
		});
		expect(await code(channelPage(who.hr, dm))).toBe('not_found');
		expect((await chatHome(who.hr, null)).openReports).toBeGreaterThan(0);
		expect(await code(reportQueue(who.ann))).toBe('forbidden');
		expect((await reportQueue(who.xan)).reports).toEqual([]);
		expect(await code(resolveReport(who.xan, { messageId: secret, outcome: 'removed' }))).toBe('not_found');
		expect(await code(resolveReport(who.ann, { messageId: secret, outcome: 'removed' }))).toBe('forbidden');
		expect(await code(resolveReport(who.hr, { messageId: secret, outcome: 'nuke' }))).toMatch(/^invalid/);

		await resolveReport(who.hr, { messageId: secret, outcome: 'removed' });
		expect((await reportQueue(who.hr)).reports.find((r) => r.id === secret)).toBeUndefined();
		expect((await channelPage(who.cat, dm)).messages.find((x) => x.id === secret)?.body).toBeNull();
		expect(await audits(secret, 'chat.remove')).toHaveLength(1);
		const [done] = await sql()<{ outcome: string; resolved_by_user_id: string }[]>`
			select outcome, resolved_by_user_id from chat_reports where message_id = ${secret}`;
		expect(done).toEqual({ outcome: 'removed', resolved_by_user_id: who.hr.user.userId });
		expect(await code(resolveReport(who.hr, { messageId: secret, outcome: 'dismissed' }))).toBe('not_found');
		expect(await code(reportMessage(who.ann, dm, secret))).toBe('not_found');
	});

	it('dismisses a report without touching the message and closes reports when the author removes it', async () => {
		const msg = await say('bob', sales, 'edgy joke');
		await reportMessage(who.ann, sales, msg);
		await resolveReport(who.hr, { messageId: msg, outcome: 'dismissed' });
		expect((await channelPage(who.ann, sales)).messages.find((x) => x.id === msg)?.body).toBe('edgy joke');
		expect(await audits(msg, 'chat.dismiss')).toEqual([{ details: { channel: sales } }]);
		const open = async () =>
			(
				await sql()<{ n: number }[]>`
				select count(*)::int as n from chat_reports where message_id = ${msg} and resolved_at is null`
			)[0].n;
		await reportMessage(who.ann, sales, msg);
		expect(await open()).toBe(0);
		await editMessage(who.bob, sales, { messageId: msg, body: 'now something abusive' });
		const heard = (await notes('hr')).length;
		await reportMessage(who.ann, sales, msg);
		expect(await open()).toBe(1);
		expect((await notes('hr')).length).toBe(heard + 1);
		await reportMessage(who.ann, sales, msg);
		expect(await open()).toBe(1);
		await resolveReport(who.hr, { messageId: msg, outcome: 'dismissed' });

		const other = await say('ann', sales, 'regret');
		await reportMessage(who.bob, sales, other);
		await removeMessage(who.ann, sales, other);
		expect((await reportQueue(who.hr)).reports.find((r) => r.id === other)).toBeUndefined();
	});
});

describe('chat compliance export', () => {
	it('needs chat.export, a reason, a scope and someone else to approve', async () => {
		expect(await code(exportsPage(who.hr))).toBe('forbidden');
		expect((await chatHome(who.own, null)).canExport).toBe(true);
		expect((await chatHome(who.hr, null)).canExport).toBe(false);
		const base = {
			reason: 'Grievance case 42 needs evidence',
			people: [id('ann')],
			from: '2026-01-01',
			to: '2026-01-31'
		};
		expect(await code(requestExport(who.own, { ...base, reason: 'short' }))).toMatch(/^invalid/);
		expect(await code(requestExport(who.own, { ...base, reason: '\u200b'.repeat(12) }))).toMatch(/^invalid/);
		expect(await code(requestExport(who.own, { ...base, reason: `${'\u200b'.repeat(8)}abcdefgh` }))).toMatch(
			/^invalid/
		);
		expect(await code(requestExport(who.own, { ...base, people: [] }))).toMatch(/^invalid/);
		expect(await code(requestExport(who.own, { ...base, to: '2025-12-01' }))).toMatch(/^invalid/);
		expect(await code(requestExport(who.own, { ...base, from: '2024-01-01', to: '2025-06-01' }))).toMatch(/^invalid/);
		expect(await code(requestExport(who.own, { ...base, from: '2999-01-01', to: '2999-01-02' }))).toBe('invalid_range');
		expect(await code(requestExport(who.own, { ...base, people: [id('xan')] }))).toBe('invalid_member');
		expect(await code(requestExport(who.xan, base))).toBe('invalid_member');
		const first = await requestExport(who.own, base);
		expect(first).toMatch(/^[0-9a-f-]{36}$/);
		expect((await notes('cmp')).at(-1)).toMatchObject({ title: 'A chat export needs a second approver' });
		expect(await code(decideExport(who.own, first, true))).toBe('self_approval');
		expect(await code(decideExport(who.xan, first, true))).toBe('not_found');
		expect(await code(exportFile(who.own, first))).toBe('not_found');
		expect((await exportsPage(who.cmp)).exports.find((x) => x.id === first)).toMatchObject({
			status: 'pending',
			canDecide: true,
			canDownload: false
		});
		await decideExport(who.cmp, first, false);
		expect(await code(decideExport(who.cmp, first, true))).toBe('decided');
		expect(await code(exportFile(who.own, first))).toBe('not_found');
		expect((await exportsPage(who.xan)).exports).toEqual([]);
	});

	it('exports everything the people wrote in the period, once approved, for 7 days', async () => {
		const today = await withTenant(userCtx(who.own), tenantToday);
		const inDm = await say('ann', dm, 'dm secret');
		const inPriv = await say('ann', priv, 'Plan v1');
		await editMessage(who.ann, priv, { messageId: inPriv, body: 'Plan v2' });
		const gone = await say('ann', sales, 'removed later');
		await removeMessage(who.ann, sales, gone);
		const old = await say('ann', sales, 'last year');
		await sql()`update chat_messages set created_at = '2025-01-01T00:00:00Z' where id = ${old}`;
		const bobs = await say('bob', sales, 'not in scope');
		const ask = await requestExport(who.own, {
			reason: 'Investigation into a leaked plan',
			people: [id('ann')],
			from: today,
			to: today
		});
		await decideExport(who.cmp, ask, true);
		expect(await code(exportFile(who.cmp, ask))).toBe('not_found');
		const file = await exportFile(who.own, ask);
		const [head, ...rows] = file.rows;
		expect(head).toEqual([
			'channel_kind',
			'channel',
			'message_id',
			'reply_to',
			'author',
			'sent_at',
			'edited_at',
			'removed_at',
			'body',
			'original_body'
		]);
		const ids = rows.map((r) => r[2]);
		expect(ids).toEqual(expect.arrayContaining([inDm, inPriv, gone]));
		expect(ids).not.toContain(old);
		expect(ids).not.toContain(bobs);
		const byId = new Map(rows.map((r) => [r[2], r]));
		expect(byId.get(inDm)?.slice(0, 2)).toEqual(['dm', expect.stringMatching(/ann person|cat person/)]);
		expect(byId.get(inDm)?.[1]).toContain(' & ');
		expect(byId.get(inPriv)?.slice(8)).toEqual(['Plan v2', 'Plan v1']);
		expect(byId.get(gone)?.[7]).not.toBeNull();
		expect(await audits(ask, 'chat.export')).toEqual([{ details: { rows: String(rows.length) } }]);
		expect((await exportsPage(who.own)).exports.find((x) => x.id === ask)).toMatchObject({
			status: 'approved',
			canDownload: true,
			canDecide: false
		});

		await sql()`update chat_exports set decided_at = now() - interval '8 days' where id = ${ask}`;
		expect(await code(exportFile(who.own, ask))).toBe('expired');
		expect((await exportsPage(who.own)).exports.find((x) => x.id === ask)?.status).toBe('expired');

		const stale = await requestExport(who.own, {
			reason: 'An old request here',
			people: [id('bob')],
			from: today,
			to: today
		});
		await sql()`update chat_exports set created_at = now() - interval '8 days' where id = ${stale}`;
		expect(await code(decideExport(who.cmp, stale, true))).toBe('expired');
	});
});
