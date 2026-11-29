import { and, desc, eq, gte, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { moduleOn } from '../modules';
import { insertFiles, prepareFiles, type AttachmentRules } from './attachments';
import { requireActiveMember } from './audience';
import { auditEvent } from './audit';
import { authPool } from './db';
import {
	chatChannels,
	chatMembers,
	chatMessages,
	chatReactions,
	chatReports,
	CHAT_EMOJI,
	CHAT_SYNCED,
	membershipRoles,
	memberships,
	rolePermissions,
	tenants
} from './db/schema';
import { now } from './clock';
import { AppError } from './errors';
import { hrMemberships } from './exits';
import { discardFiles, filesFor } from './file-store';
import { tenantToday } from './lifecycle';
import { log } from './log';
import { moduleOverrides } from './modules';
import { notify, sendAll } from './notifications';
import { publishLive } from './live-bus';
import { hitOrLocal } from './ratelimit';
import { scopesOf, userCtx, type Access, type requireMember } from './rbac/access';
import { redis, rkey } from './redis';
import { systemCtx, withTenant, type Tx } from './tenancy';

type Member = ReturnType<typeof requireMember>;

export const CHAT = {
	message: 4000,
	name: 80,
	page: 50,
	perMinute: 30,
	mentions: 10,
	group: 20,
	channels: 300,
	reportsPerHour: 10,
	createdPerHour: 10,
	archiveDays: 90,
	listed: 500,
	editMinutes: 15,
	replies: 200,
	reactsPerMinute: 60,
	editsPerMinute: 30
};
export const FORMER = 'Former employee';
const SYNCED_LIST = CHAT_SYNCED.map((k) => `'${k}'`).join(',');
const SYNCED = sql.raw(SYNCED_LIST);
const lower = z.uuid().transform((v) => v.toLowerCase());
const HISTORY_FROM_JOIN = ['private', 'group'];

const uuids = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
const missing = () => new AppError('not_found', 'That conversation does not exist.', 404);
export const plain = (v: string) => !/(?![\n\t])\p{Cc}|[\u202a-\u202e\u2066-\u2069]/u.test(v);
const visible = (v: string) => /[^\s\p{Cf}]/u.test(v);
const bareName = (v: string) => !/[\p{Cc}\p{Cf}]/u.test(v);
const belongs = (m: string, c: string) =>
	sql.raw(`(${c}.archived_at is not null or ${c}.kind not in (${SYNCED_LIST}) or exists (
		select 1 from employees e
		where e.id = (select ms.employee_id from memberships ms where ms.id = ${m}.membership_id)
			and e.status <> 'exited' and case ${c}.kind
			when 'department' then e.department_id::text = ${c}.source_key
			when 'branch' then e.branch_id::text = ${c}.source_key
			when 'project' then exists (select 1 from project_members pm
				where pm.employee_id = e.id and pm.project_id::text = ${c}.source_key)
			else to_char(e.join_date, 'YYYY-MM') = ${c}.source_key end)
	or (${c}.kind = 'onboarding' and exists (select 1 from membership_roles mr join roles r on r.id = mr.role_id
		where mr.membership_id = ${m}.membership_id and r.key in ('owner', 'hr_admin'))))`);

export async function chatOn(tx: Tx) {
	return moduleOn(await moduleOverrides(tx), 'chat');
}

async function syncChannels(tx: Tx, tenantId: string) {
	await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`chat_sync:${tenantId}`}))`);
	await tx.execute(sql`set local enable_nestloop = off`);
	const today = await tenantToday(tx);
	const hr = await hrMemberships(tx);
	await tx.execute(sql`
		insert into chat_channels (tenant_id, kind, source_key, name)
		select ${tenantId}::uuid, 'department', d.id::text, left(d.name::text, 80) from departments d
		union all
		select ${tenantId}::uuid, 'branch', b.id::text, left(b.name::text, 80) from branches b
		union all
		select ${tenantId}::uuid, 'project', p.id::text, left(p.name::text, 80) from projects p where p.status <> 'closed'
		union all
		select distinct ${tenantId}::uuid, 'onboarding', to_char(e.join_date, 'YYYY-MM'),
			'Joined in ' || to_char(e.join_date, 'FMMonth YYYY')
		from employees e
		where e.join_date <= ${today}::date
			and date_trunc('month', e.join_date) + interval '1 month' + ${`${CHAT.archiveDays} days`}::interval > ${today}::date
		on conflict (tenant_id, kind, source_key) do update set name = excluded.name, archived_at = null
		where chat_channels.name is distinct from excluded.name or chat_channels.archived_at is not null`);
	await tx.execute(sql`
		update chat_channels c set archived_at = now()
		where c.archived_at is null and c.kind in (${SYNCED}) and not case c.kind
			when 'department' then exists (select 1 from departments d where d.id::text = c.source_key)
			when 'branch' then exists (select 1 from branches b where b.id::text = c.source_key)
			when 'project' then exists (select 1 from projects p where p.id::text = c.source_key and p.status <> 'closed')
			else to_date(c.source_key || '-01', 'YYYY-MM-DD') + interval '1 month'
				+ ${`${CHAT.archiveDays} days`}::interval > ${today}::date
		end`);
	await tx.execute(sql`
		with live as (
			select tu.membership_id as mid, e.id as eid, e.department_id, e.branch_id, e.join_date
			from tenant_users tu join employees e on e.id = tu.employee_id
			where tu.membership_status = 'active' and tu.user_status = 'active' and e.status <> 'exited'
		),
		open as (select id, kind, source_key from chat_channels where archived_at is null and kind in (${SYNCED})),
		raw as (
			select c.id as channel_id, l.mid, 'member' as role from open c join live l
				on c.kind = 'department' and c.source_key = l.department_id::text
			union all
			select c.id, l.mid, 'member' from open c join live l on c.kind = 'branch' and c.source_key = l.branch_id::text
			union all
			select c.id, l.mid, 'member' from open c
				join project_members pm on c.kind = 'project' and c.source_key = pm.project_id::text
				join live l on l.eid = pm.employee_id
			union all
			select c.id, l.mid, 'member' from open c join live l
				on c.kind = 'onboarding' and c.source_key = to_char(l.join_date, 'YYYY-MM')
			union all
			select c.id, h.mid, 'admin' from open c cross join unnest(${uuids(hr)}) as h(mid) where c.kind = 'onboarding'
		),
		want as (
			select distinct on (channel_id, mid) channel_id, mid, role from raw order by channel_id, mid, role = 'admin' desc
		),
		added as (
			insert into chat_members (tenant_id, channel_id, membership_id, role)
			select ${tenantId}::uuid, channel_id, mid, role from want
			on conflict (tenant_id, channel_id, membership_id) do update set role = excluded.role
			where chat_members.role <> excluded.role
			returning 1
		)
		delete from chat_members m using chat_channels c
		where c.id = m.channel_id and c.kind in (${SYNCED}) and c.archived_at is null
			and not exists (select 1 from want w where w.channel_id = m.channel_id and w.mid = m.membership_id)`);
	await tx.execute(sql`
		insert into chat_members (tenant_id, channel_id, membership_id)
		select ${tenantId}::uuid, c.id, p.mid from chat_channels c
		cross join unnest(string_to_array(c.source_key, ':')::uuid[]) as p(mid)
		where c.kind = 'dm' and p.mid in (select tu.membership_id from tenant_users tu
			where tu.membership_status = 'active' and tu.user_status = 'active')
		on conflict do nothing`);
	await tx.execute(sql`
		delete from chat_members m where m.membership_id not in (select tu.membership_id from tenant_users tu
			where tu.membership_status = 'active' and tu.user_status = 'active')`);
}

export async function syncTenantChat(tenantId: string, force = false) {
	if (!force) {
		const fresh = await redis()
			.set(rkey('chat-sync', tenantId), '1', 'PX', 30_000, 'NX')
			.catch(() => 'OK');
		if (fresh !== 'OK') return false;
	}
	return withTenant(systemCtx(tenantId), async (tx) => {
		if (!(await chatOn(tx))) return false;
		await syncChannels(tx, tenantId);
		return true;
	});
}

export async function runChat() {
	const list = await authPool().db.select({ id: tenants.id }).from(tenants).where(eq(tenants.status, 'active'));
	await list.reduce<Promise<void>>(
		(prior, t) =>
			prior.then(() =>
				syncTenantChat(t.id, true)
					.then(() => undefined)
					.catch((err) => log.error({ tenantId: t.id, err: (err as Error).message }, 'chat sync failed'))
			),
		Promise.resolve()
	);
}

export async function forgetChatters(tx: Tx, membershipIds: string[]) {
	if (!membershipIds.length) return;
	await tx
		.update(chatMessages)
		.set({ authorMembershipId: null })
		.where(inArray(chatMessages.authorMembershipId, membershipIds));
	await tx
		.update(chatMessages)
		.set({
			mentions: sql`array(select x from unnest(${chatMessages.mentions}) x where x <> all(${uuids(membershipIds)}))`
		})
		.where(sql`${chatMessages.mentions} && ${uuids(membershipIds)}`);
	await tx.delete(chatReactions).where(inArray(chatReactions.membershipId, membershipIds));
	await tx.delete(chatMembers).where(inArray(chatMembers.membershipId, membershipIds));
}

type Channel = typeof chatChannels.$inferSelect;
type Seat = typeof chatMembers.$inferSelect;

async function seatFor(tx: Tx, access: Access, channelId: string) {
	if (!z.uuid().safeParse(channelId).success) throw missing();
	await requireActiveMember(tx, access.membershipId);
	const [row] = await tx
		.select({
			channel: chatChannels,
			seat: chatMembers,
			belongs: sql<boolean>`${belongs('chat_members', 'chat_channels')}`
		})
		.from(chatChannels)
		.leftJoin(
			chatMembers,
			and(eq(chatMembers.channelId, chatChannels.id), eq(chatMembers.membershipId, access.membershipId))
		)
		.where(eq(chatChannels.id, channelId));
	const seat = row?.belongs ? row.seat : null;
	if (!row || (!seat && row.channel.kind !== 'public')) throw missing();
	return { channel: row.channel as Channel, seat: seat as Seat | null };
}

async function partnerActive(tx: Tx, c: Channel, me: string) {
	const other = dmOther(c, me);
	if (!other) return true;
	const [row] = await tx.execute<{ id: string }>(sql`select membership_id as id from tenant_users
		where membership_id = ${other}::uuid and membership_status = 'active' and user_status = 'active'`);
	return !!row;
}

async function directMembers(tx: Tx, c: Channel) {
	if (c.kind === 'dm') return c.sourceKey?.split(':') ?? [];
	if (c.kind !== 'group') return undefined;
	const rows = await tx
		.select({ id: chatMembers.membershipId })
		.from(chatMembers)
		.where(eq(chatMembers.channelId, c.id));
	return rows.map((r) => r.id);
}

const threadAfter = (x: string, since: SQL) => {
	const m = sql.raw(x);
	return sql`(${m}.created_at >= ${since} and (${m}.parent_id is null or exists (
		select 1 from chat_messages p where p.id = ${m}.parent_id and p.created_at >= ${since})))`;
};
const sinceDate = (d: Date) => sql`${d.toISOString()}::timestamptz`;

const floorFor = (c: Channel, seat: Seat | null) =>
	seat && HISTORY_FROM_JOIN.includes(c.kind) ? seat.createdAt : null;

const dmOther = (c: { kind: string; sourceKey: string | null }, me: string) =>
	c.kind === 'dm' ? (c.sourceKey?.split(':').find((id) => id !== me) ?? null) : null;

export async function liveNames(tx: Tx, ids: string[]) {
	if (!ids.length) return new Map<string, string>();
	const rows = await tx.execute<{ id: string; name: string }>(
		sql`select membership_id as id, name from tenant_users where membership_id in ${ids}
			and membership_status <> 'disabled'`
	);
	return new Map(rows.map((r) => [r.id, r.name]));
}

const TABS = ['all', 'unread', 'direct', 'channels'] as const;

export async function chatHome(m: Member, rawTab: string | null) {
	await syncTenantChat(m.tenant.id);
	const tab = (TABS as readonly string[]).includes(rawTab ?? '') ? (rawTab as (typeof TABS)[number]) : 'all';
	return withTenant(userCtx(m), async (tx) => {
		await requireActiveMember(tx, m.access.membershipId);
		const me = m.access.membershipId;
		const rows = await tx.execute<{
			id: string;
			kind: string;
			name: string | null;
			source_key: string | null;
			archived: boolean;
			muted: boolean;
			unread: number;
			last_at: Date | null;
		}>(sql`
			select c.id, c.kind, c.name, c.source_key, c.archived_at is not null as archived, m.muted,
				(select count(*) from chat_messages x where x.channel_id = c.id and x.created_at > m.last_read_at
					and x.deleted_at is null and x.author_membership_id is distinct from m.membership_id
					and (c.kind not in ('private', 'group') or ${threadAfter('x', sql.raw('m.created_at'))}))::int as unread,
				(select max(x.created_at) from chat_messages x where x.channel_id = c.id) as last_at
			from chat_members m join chat_channels c on c.id = m.channel_id
			where m.membership_id = ${me}::uuid and ${belongs('m', 'c')}
			order by last_at desc nulls last, c.name
			limit ${CHAT.channels}`);
		const names = await liveNames(
			tx,
			rows.map((r) => dmOther({ kind: r.kind, sourceKey: r.source_key }, me)).filter((v): v is string => !!v)
		);
		const all = rows.map((r) => {
			const other = dmOther({ kind: r.kind, sourceKey: r.source_key }, me);
			return {
				id: r.id,
				kind: r.kind,
				name: r.kind === 'dm' ? ((other && names.get(other)) ?? FORMER) : (r.name ?? ''),
				archived: r.archived,
				muted: r.muted,
				unread: r.unread,
				lastAt: r.last_at
			};
		});
		const direct = (k: string) => k === 'dm' || k === 'group';
		const shown = all.filter((c) =>
			tab === 'unread' ? c.unread > 0 : tab === 'direct' ? direct(c.kind) : tab === 'channels' ? !direct(c.kind) : true
		);
		const joinable =
			tab === 'channels' || tab === 'all'
				? await tx.execute<{ id: string; name: string }>(sql`
					select c.id, c.name from chat_channels c
					where c.kind = 'public' and c.archived_at is null and not exists (
						select 1 from chat_members m where m.channel_id = c.id and m.membership_id = ${me}::uuid)
					order by c.name limit 100`)
				: [];
		const people = await tx.execute<{ id: string; name: string }>(sql`
			select membership_id as id, name from tenant_users
			where membership_status = 'active' and user_status = 'active' and membership_id <> ${me}::uuid
			order by name limit 1000`);
		const canModerate = scopesOf(m.access, 'chat.moderate').includes('all');
		const [open] = canModerate
			? await tx
					.select({ n: sql<number>`count(distinct ${chatReports.messageId})::int` })
					.from(chatReports)
					.where(isNull(chatReports.resolvedAt))
			: [{ n: 0 }];
		return {
			tab,
			canModerate,
			openReports: open.n,
			canExport: scopesOf(m.access, 'chat.export').includes('all'),
			channels: shown,
			unread: all.reduce((n, c) => n + (c.muted ? 0 : c.unread), 0),
			joinable: [...joinable],
			people: [...people]
		};
	});
}

const idList = (max: number, message: string) =>
	z
		.array(lower)
		.max(max, message)
		.transform((ids) => [...new Set(ids)]);

async function activeOthers(tx: Tx, me: string, ids: string[]) {
	if (!ids.length) return [];
	const rows = await tx.execute<{ id: string }>(sql`
		select membership_id as id from tenant_users where membership_id in ${ids}
			and membership_status = 'active' and user_status = 'active' and membership_id <> ${me}::uuid`);
	if (rows.length !== ids.length)
		throw new AppError('invalid_member', 'Pick active people in this organisation other than yourself.', 400);
	return ids;
}

async function creationLimit(m: Member) {
	const h = await hitOrLocal('chat-create', m.access.membershipId, CHAT.createdPerHour, 3_600_000);
	if (!h.ok) throw new AppError('rate_limited', 'You have started a lot of conversations. Try again later.', 429);
}

export async function openDirect(m: Member, raw: { membershipId?: string }) {
	const other = z
		.uuid({ message: 'Pick a person.' })
		.transform((v) => v.toLowerCase())
		.parse(raw.membershipId);
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		await requireActiveMember(tx, m.access.membershipId);
		const me = m.access.membershipId;
		await activeOthers(tx, me, [other]);
		const key = [me, other].sort().join(':');
		const [existing] = await tx
			.select({ id: chatChannels.id })
			.from(chatChannels)
			.where(and(eq(chatChannels.kind, 'dm'), eq(chatChannels.sourceKey, key)));
		if (!existing) await creationLimit(m);
		const [c] = existing
			? [existing]
			: await tx
					.insert(chatChannels)
					.values({ tenantId: m.tenant.id, kind: 'dm', sourceKey: key, createdByMembershipId: me })
					.onConflictDoUpdate({
						target: [chatChannels.tenantId, chatChannels.kind, chatChannels.sourceKey],
						set: { kind: 'dm' }
					})
					.returning({ id: chatChannels.id });
		await tx
			.insert(chatMembers)
			.values([me, other].map((membershipId) => ({ tenantId: m.tenant.id, channelId: c.id, membershipId })))
			.onConflictDoNothing();
		return c.id;
	});
}

export const channelSchema = z.object({
	kind: z.enum(['group', 'public', 'private'], { message: 'Pick a kind of conversation.' }),
	name: z
		.string()
		.trim()
		.min(1, 'Give it a name.')
		.max(CHAT.name, `Keep the name under ${CHAT.name} characters.`)
		.refine(bareName, 'The name cannot contain line breaks, tabs or invisible characters.'),
	members: idList(CHAT.group, `Add at most ${CHAT.group} people.`)
});

export async function createChannel(m: Member, raw: { kind?: string; name?: string; members: string[] }) {
	const input = channelSchema.parse(raw);
	if (input.kind === 'group' && !input.members.length)
		throw new AppError('invalid_member', 'Add at least one person to the group.', 400);
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		await requireActiveMember(tx, m.access.membershipId);
		const me = m.access.membershipId;
		const others = await activeOthers(tx, me, input.members);
		await creationLimit(m);
		const [c] = await tx
			.insert(chatChannels)
			.values({ tenantId: m.tenant.id, kind: input.kind, name: input.name, createdByMembershipId: me })
			.returning({ id: chatChannels.id })
			.catch((err: { code?: string }) => {
				if (err.code === '23505' || (err as { cause?: { code?: string } }).cause?.code === '23505')
					throw new AppError('name_taken', 'A channel with that name already exists.', 409);
				throw err;
			});
		await tx
			.insert(chatMembers)
			.values([
				{ tenantId: m.tenant.id, channelId: c.id, membershipId: me, role: 'admin' },
				...others.map((membershipId) => ({ tenantId: m.tenant.id, channelId: c.id, membershipId }))
			]);
		await publishLive({ t: 'seat', tenant: m.tenant.id, channel: c.id, add: [me, ...others] });
		return c.id;
	});
}

const cursorSchema = z.uuid().optional().catch(undefined);

type Row = typeof chatMessages.$inferSelect;
type Reaction = { emoji: string; count: number; mine: boolean };

const removed = () => new AppError('removed', 'That message was removed.', 409);
const readOnly = () => new AppError('archived', 'This conversation is read only.', 409);
const emojiOrder = (e: string) => (CHAT_EMOJI as readonly string[]).indexOf(e);

const moderatesHere = (access: Access, c: Channel, seat: Seat | null) =>
	c.kind !== 'dm' &&
	(seat?.role === 'admin' || (scopesOf(access, 'chat.moderate').includes('all') && (!!seat || c.kind === 'public')));

async function messageIn(tx: Tx, c: Channel, seat: Seat | null, messageId: string) {
	const floor = floorFor(c, seat);
	const [msg] = await tx
		.select()
		.from(chatMessages)
		.where(
			and(
				eq(chatMessages.id, messageId),
				eq(chatMessages.channelId, c.id),
				floor ? threadAfter('chat_messages', sinceDate(floor)) : undefined
			)
		);
	if (!msg) throw new AppError('not_found', 'That message does not exist.', 404);
	return msg;
}

async function reactionsFor(tx: Tx, me: string, ids: string[]) {
	if (!ids.length) return new Map<string, Reaction[]>();
	const rows = await tx.execute<Reaction & { id: string }>(sql`
		select message_id as id, emoji, count(*)::int as count, bool_or(membership_id = ${me}::uuid) as mine
		from chat_reactions where message_id = any(${uuids(ids)}) group by message_id, emoji`);
	return new Map(
		[...Map.groupBy(rows, (r) => r.id)].map(([id, list]) => [
			id,
			list
				.map(({ emoji, count, mine }) => ({ emoji, count, mine }))
				.sort((a, b) => emojiOrder(a.emoji) - emojiOrder(b.emoji))
		])
	);
}

async function replyCounts(tx: Tx, ids: string[], floor: Date | null) {
	if (!ids.length) return new Map<string, { count: number; last: Date }>();
	const rows = await tx.execute<{ id: string; count: number; last: string }>(sql`
		select parent_id as id, count(*)::int as count, max(created_at) as last from chat_messages
		where parent_id = any(${uuids(ids)}) and deleted_at is null
			${floor ? sql`and created_at >= ${floor.toISOString()}::timestamptz` : sql``}
		group by parent_id`);
	return new Map(rows.map((r) => [r.id, { count: r.count, last: new Date(r.last) }]));
}

export async function channelPage(
	m: Member,
	channelId: string,
	q: { before?: string | null; thread?: string | null } = {}
) {
	await syncTenantChat(m.tenant.id);
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const me = m.access.membershipId;
		const { channel: c, seat } = await seatFor(tx, m.access, channelId);
		const before = cursorSchema.parse(q.before ?? undefined);
		const threadId = cursorSchema.parse(q.thread ?? undefined);
		const floor = floorFor(c, seat);
		const inView = and(eq(chatMessages.channelId, c.id), floor ? gte(chatMessages.createdAt, floor) : undefined);
		const [anchor] = before
			? await tx
					.select({ at: chatMessages.createdAt, id: chatMessages.id })
					.from(chatMessages)
					.where(and(eq(chatMessages.id, before), eq(chatMessages.channelId, c.id)))
			: [];
		const rows = await tx
			.select()
			.from(chatMessages)
			.where(
				and(
					inView,
					isNull(chatMessages.parentId),
					anchor
						? or(
								lt(chatMessages.createdAt, anchor.at),
								and(eq(chatMessages.createdAt, anchor.at), lt(chatMessages.id, anchor.id))
							)
						: undefined
				)
			)
			.orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
			.limit(CHAT.page + 1);
		const more = rows.length > CHAT.page;
		const page = rows.slice(0, CHAT.page).reverse();
		const [parent] = threadId
			? await tx
					.select()
					.from(chatMessages)
					.where(and(inView, eq(chatMessages.id, threadId), isNull(chatMessages.parentId)))
			: [];
		const replies = parent
			? (
					await tx
						.select()
						.from(chatMessages)
						.where(and(inView, eq(chatMessages.parentId, parent.id)))
						.orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
						.limit(CHAT.replies)
				).reverse()
			: [];
		const shown = [...page, ...(parent ? [parent, ...replies] : [])];
		const members = await tx.execute<{ id: string; role: string; name: string | null }>(sql`
			select m.membership_id as id, m.role, tu.name from chat_members m
			left join tenant_users tu on tu.membership_id = m.membership_id and tu.membership_status <> 'disabled'
			where m.channel_id = ${c.id}::uuid
			order by m.membership_id = ${me}::uuid desc, tu.name nulls last limit ${CHAT.listed}`);
		const [{ count }] = await tx
			.select({ count: sql<number>`count(*)::int` })
			.from(chatMembers)
			.where(eq(chatMembers.channelId, c.id));
		const other = dmOther(c, me);
		const names = await liveNames(tx, [
			...new Set([
				...shown.flatMap((r) => [...(r.authorMembershipId ? [r.authorMembershipId] : []), ...r.mentions]),
				...(other ? [other] : [])
			])
		]);
		const ids = [...new Set(shown.map((r) => r.id))];
		const attached = await filesFor(tx, 'chat_message', ids);
		const reactions = await reactionsFor(tx, me, ids);
		const threads = await replyCounts(tx, [...page.map((r) => r.id), ...(parent ? [parent.id] : [])], floor);
		if (seat && !before && !parent)
			await tx.update(chatMembers).set({ lastReadAt: new Date() }).where(eq(chatMembers.id, seat.id));
		const synced = (CHAT_SYNCED as readonly string[]).includes(c.kind);
		const canAdd = seat?.role === 'admin' && ['private', 'group'].includes(c.kind) && !c.archivedAt;
		const people = canAdd
			? await tx.execute<{ id: string; name: string }>(sql`
				select tu.membership_id as id, tu.name from tenant_users tu
				where tu.membership_status = 'active' and tu.user_status = 'active' and not exists (
					select 1 from chat_members m where m.channel_id = ${c.id}::uuid and m.membership_id = tu.membership_id)
				order by tu.name limit 1000`)
			: [];
		const canWrite = !!seat && !c.archivedAt && (await partnerActive(tx, c, me));
		const moderate = moderatesHere(m.access, c, seat);
		const at = now().getTime();
		const shape = (r: Row) => {
			const live = !r.deletedAt;
			const mine = r.authorMembershipId === me;
			const thread = threads.get(r.id);
			return {
				id: r.id,
				body: live ? r.body : null,
				at: r.createdAt,
				mine,
				author: (r.authorMembershipId && names.get(r.authorMembershipId)) ?? FORMER,
				mentions: r.mentions.map((x) => names.get(x)).filter((v): v is string => !!v),
				files: live ? (attached.get(r.id) ?? []) : [],
				edited: live && !!r.editedAt,
				canEdit: live && mine && canWrite && at - r.createdAt.getTime() < CHAT.editMinutes * 60_000,
				canRemove: live && (mine || moderate),
				canReport: live && !mine && !!seat,
				reactions: live ? (reactions.get(r.id) ?? []) : [],
				replies: thread?.count ?? 0,
				lastReply: thread?.last ?? null
			};
		};
		return {
			channel: {
				id: c.id,
				kind: c.kind,
				name: c.kind === 'dm' ? ((other && names.get(other)) ?? FORMER) : (c.name ?? ''),
				archived: !!c.archivedAt,
				synced
			},
			member: !!seat,
			muted: seat?.muted ?? false,
			canWrite,
			canLeave: !!seat && ['public', 'private', 'group'].includes(c.kind),
			canAdd,
			people: [...people],
			emoji: [...CHAT_EMOJI],
			more,
			oldest: page[0]?.id ?? null,
			messages: page.map(shape),
			thread: parent
				? { parent: shape(parent), replies: replies.map(shape), capped: replies.length === CHAT.replies }
				: null,
			memberCount: count,
			members: members.map((x) => ({ id: x.id, role: x.role, me: x.id === me, name: x.name ?? FORMER }))
		};
	});
}

export const bodySchema = z
	.string()
	.transform((v) => v.replaceAll('\r\n', '\n').trim())
	.pipe(
		z
			.string()
			.min(1, 'Write a message.')
			.max(CHAT.message, `Keep the message under ${CHAT.message} characters.`)
			.refine(plain, 'The message cannot contain control characters.')
			.refine(visible, 'Write a message.')
	);

export const messageSchema = z.object({
	body: bodySchema,
	mentions: idList(CHAT.mentions, `Mention at most ${CHAT.mentions} people.`),
	parent: z
		.string()
		.optional()
		.transform((v) => v || undefined)
		.pipe(lower.optional())
});

export async function sendMessage(
	m: Member,
	channelId: string,
	raw: { body?: string; mentions: string[]; parent?: string },
	attached: File[] = []
) {
	const input = messageSchema.parse({ body: raw.body ?? '', mentions: raw.mentions, parent: raw.parent });
	const limit = await hitOrLocal('chat-send', m.access.membershipId, CHAT.perMinute, 60_000);
	if (!limit.ok) throw new AppError('rate_limited', 'You are sending messages too fast. Wait a moment.', 429);
	const stored = attached.length ? await prepareFiles(m.tenant.id, 'chat_message', attached) : [];
	const mails = await withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const me = m.access.membershipId;
		const { channel: c, seat } = await seatFor(tx, m.access, channelId);
		if (!seat) throw new AppError('forbidden', 'Join the channel to write in it.', 403);
		if (c.archivedAt) throw new AppError('archived', 'This conversation is archived.', 409);
		if (!(await partnerActive(tx, c, me)))
			throw new AppError('archived', 'This person no longer has access, so the conversation is read only.', 409);
		const parent = input.parent ? await messageIn(tx, c, seat, input.parent) : null;
		if (parent?.parentId) throw new AppError('not_found', 'That message does not exist.', 404);
		if (parent?.deletedAt) throw new AppError('removed', 'That message was removed, so you cannot reply to it.', 409);
		const replyTo = parent?.authorMembershipId && parent.authorMembershipId !== me ? parent.authorMembershipId : null;
		const wanted = [...new Set([...input.mentions, ...(replyTo ? [replyTo] : [])])];
		const seated = wanted.length
			? await tx
					.select({ id: chatMembers.membershipId })
					.from(chatMembers)
					.where(and(eq(chatMembers.channelId, c.id), inArray(chatMembers.membershipId, wanted)))
			: [];
		const inside = new Set(seated.map((r) => r.id));
		if (input.mentions.some((id) => id === me || !inside.has(id)))
			throw new AppError('invalid_mention', 'You can only mention other people in this conversation.', 400);
		const [msg] = await tx
			.insert(chatMessages)
			.values({
				tenantId: m.tenant.id,
				channelId: c.id,
				parentId: parent?.id ?? null,
				authorMembershipId: me,
				body: input.body,
				mentions: input.mentions
			})
			.returning({ id: chatMessages.id, createdAt: chatMessages.createdAt });
		if (stored.length) await insertFiles(tx, userCtx(m), 'chat_message', msg.id, stored);
		await publishLive({
			t: 'msg',
			tenant: m.tenant.id,
			channel: c.id,
			at: msg.createdAt.getTime(),
			to: await directMembers(tx, c)
		});
		await tx.update(chatMembers).set({ lastReadAt: new Date() }).where(eq(chatMembers.id, seat.id));
		const where = c.kind === 'dm' ? 'a direct message' : (c.name ?? 'a conversation');
		const link = parent ? `chat/${c.id}?thread=${parent.id}` : `chat/${c.id}`;
		const mentioned = await notify(
			tx,
			m.tenant.id,
			input.mentions,
			{ category: 'chat', title: `You were mentioned in ${where}`, link },
			m.tenant.slug
		);
		const replied =
			replyTo && inside.has(replyTo) && !input.mentions.includes(replyTo)
				? await notify(
						tx,
						m.tenant.id,
						[replyTo],
						{ category: 'chat', title: `Someone replied to your message in ${where}`, link },
						m.tenant.slug
					)
				: [];
		return [...mentioned, ...replied];
	}).catch(async (err) => {
		await discardFiles(stored);
		throw err;
	});
	await sendAll(mails);
}

const editSchema = z.object({ messageId: lower, body: bodySchema });

export async function editMessage(m: Member, channelId: string, raw: { messageId?: string; body?: string }) {
	const input = editSchema.parse({ messageId: raw.messageId, body: raw.body ?? '' });
	const limit = await hitOrLocal('chat-edit', m.access.membershipId, CHAT.editsPerMinute, 60_000);
	if (!limit.ok) throw new AppError('rate_limited', 'You are editing too fast. Wait a moment.', 429);
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const me = m.access.membershipId;
		const { channel: c, seat } = await seatFor(tx, m.access, channelId);
		const msg = await messageIn(tx, c, seat, input.messageId);
		if (msg.authorMembershipId !== me) throw new AppError('forbidden', 'You can only edit your own messages.', 403);
		if (msg.deletedAt) throw removed();
		if (!seat || c.archivedAt || !(await partnerActive(tx, c, me))) throw readOnly();
		if (now().getTime() - msg.createdAt.getTime() >= CHAT.editMinutes * 60_000)
			throw new AppError('too_late', `Messages can be edited for ${CHAT.editMinutes} minutes after sending.`, 409);
		if (msg.body === input.body) return;
		await tx
			.update(chatMessages)
			.set({
				body: input.body,
				editedAt: now(),
				originalBody: sql`coalesce(${chatMessages.originalBody}, ${chatMessages.body})`
			})
			.where(eq(chatMessages.id, msg.id));
		await publishLive({ t: 'msg', tenant: m.tenant.id, channel: c.id, at: now().getTime() });
	});
}

export async function removeAndResolve(tx: Tx, m: Member, msg: { id: string; channelId: string }, audited: boolean) {
	await tx
		.update(chatMessages)
		.set({ deletedAt: now(), deletedByUserId: m.user.userId })
		.where(and(eq(chatMessages.id, msg.id), isNull(chatMessages.deletedAt)));
	if (audited) await auditEvent(tx, userCtx(m), 'chat_messages', msg.id, 'chat.remove', { channel: msg.channelId });
	await tx
		.update(chatReports)
		.set({ resolvedAt: now(), resolvedByUserId: m.user.userId, outcome: 'removed' })
		.where(and(eq(chatReports.messageId, msg.id), isNull(chatReports.resolvedAt)));
	await publishLive({ t: 'msg', tenant: m.tenant.id, channel: msg.channelId, at: now().getTime() });
}

export async function removeMessage(m: Member, channelId: string, rawId: string) {
	const messageId = lower.safeParse(rawId);
	if (!messageId.success) throw new AppError('not_found', 'That message does not exist.', 404);
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const { channel: c, seat } = await seatFor(tx, m.access, channelId);
		const msg = await messageIn(tx, c, seat, messageId.data);
		if (msg.deletedAt) return;
		const mine = msg.authorMembershipId === m.access.membershipId;
		if (!mine && !moderatesHere(m.access, c, seat))
			throw new AppError('forbidden', 'You can only remove your own messages.', 403);
		await removeAndResolve(tx, m, msg, !mine);
	});
}

const reactSchema = z.object({
	messageId: lower,
	emoji: z.enum(CHAT_EMOJI, { message: 'Pick a reaction.' })
});

export async function reactMessage(m: Member, channelId: string, raw: { messageId?: string; emoji?: string }) {
	const input = reactSchema.parse(raw);
	const limit = await hitOrLocal('chat-react', m.access.membershipId, CHAT.reactsPerMinute, 60_000);
	if (!limit.ok) throw new AppError('rate_limited', 'You are reacting too fast. Wait a moment.', 429);
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const me = m.access.membershipId;
		const { channel: c, seat } = await seatFor(tx, m.access, channelId);
		if (!seat) throw new AppError('forbidden', 'Join the channel to react in it.', 403);
		if (c.archivedAt || !(await partnerActive(tx, c, me))) throw readOnly();
		const msg = await messageIn(tx, c, seat, input.messageId);
		if (msg.deletedAt) throw removed();
		const added = await tx
			.insert(chatReactions)
			.values({ tenantId: m.tenant.id, messageId: msg.id, membershipId: me, emoji: input.emoji })
			.onConflictDoNothing()
			.returning({ id: chatReactions.id });
		if (!added.length)
			await tx
				.delete(chatReactions)
				.where(
					and(
						eq(chatReactions.messageId, msg.id),
						eq(chatReactions.membershipId, me),
						eq(chatReactions.emoji, input.emoji)
					)
				);
		await publishLive({ t: 'msg', tenant: m.tenant.id, channel: c.id, at: now().getTime() });
	});
}

export async function joinChannel(m: Member, channelId: string) {
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const { channel: c, seat } = await seatFor(tx, m.access, channelId);
		if (seat) return;
		if (c.kind !== 'public' || c.archivedAt) throw missing();
		await tx
			.insert(chatMembers)
			.values({ tenantId: m.tenant.id, channelId: c.id, membershipId: m.access.membershipId })
			.onConflictDoNothing();
		await publishLive({ t: 'seat', tenant: m.tenant.id, channel: c.id, add: [m.access.membershipId] });
	});
}

export async function leaveChannel(m: Member, channelId: string) {
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const { channel: c, seat } = await seatFor(tx, m.access, channelId);
		if (!seat) throw missing();
		if (!['public', 'private', 'group'].includes(c.kind))
			throw new AppError('forbidden', 'You stay in this conversation while HR data says you belong here.', 403);
		await tx.delete(chatMembers).where(eq(chatMembers.id, seat.id));
		await publishLive({ t: 'seat', tenant: m.tenant.id, channel: c.id, drop: [seat.membershipId] });
	});
}

export async function addMembers(m: Member, channelId: string, raw: { members: string[] }) {
	const members = idList(CHAT.group, `Add at most ${CHAT.group} people at a time.`).parse(raw.members);
	if (!members.length) throw new AppError('invalid_member', 'Pick someone to add.', 400);
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const { channel: c, seat } = await seatFor(tx, m.access, channelId);
		if (!seat || seat.role !== 'admin' || !['private', 'group'].includes(c.kind) || c.archivedAt)
			throw new AppError('forbidden', 'Only the admins of this conversation can add people.', 403);
		const others = await activeOthers(tx, m.access.membershipId, members);
		const [{ n }] = await tx
			.select({ n: sql<number>`count(*)::int` })
			.from(chatMembers)
			.where(eq(chatMembers.channelId, c.id));
		if (c.kind === 'group' && n + others.length > CHAT.group + 1)
			throw new AppError('group_full', `A group holds at most ${CHAT.group + 1} people.`, 400);
		await tx
			.insert(chatMembers)
			.values(others.map((membershipId) => ({ tenantId: m.tenant.id, channelId: c.id, membershipId })))
			.onConflictDoNothing();
		await publishLive({ t: 'seat', tenant: m.tenant.id, channel: c.id, add: others });
	});
}

export async function setMuted(m: Member, channelId: string, muted: boolean) {
	return withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const { seat } = await seatFor(tx, m.access, channelId);
		if (!seat) throw missing();
		await tx.update(chatMembers).set({ muted }).where(eq(chatMembers.id, seat.id));
	});
}

export async function holders(tx: Tx, permission: 'chat.moderate' | 'chat.export') {
	const rows = await tx
		.selectDistinct({ id: memberships.id })
		.from(membershipRoles)
		.innerJoin(memberships, eq(memberships.id, membershipRoles.membershipId))
		.innerJoin(rolePermissions, eq(rolePermissions.roleId, membershipRoles.roleId))
		.where(
			and(
				eq(rolePermissions.permission, permission),
				eq(rolePermissions.scope, 'all'),
				eq(memberships.status, 'active')
			)
		);
	return rows.map((r) => r.id);
}

export async function reportMessage(m: Member, channelId: string, messageId: string) {
	const id = lower.safeParse(messageId);
	if (!id.success) throw missing();
	const limit = await hitOrLocal('chat-report', m.access.membershipId, CHAT.reportsPerHour, 3_600_000);
	if (!limit.ok) throw new AppError('rate_limited', 'You have reported a lot of messages. Try again later.', 429);
	const mails = await withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		const me = m.access.membershipId;
		const { channel: c, seat } = await seatFor(tx, m.access, channelId);
		const msg = await messageIn(tx, c, seat, id.data);
		if (msg.deletedAt) throw new AppError('not_found', 'That message does not exist.', 404);
		if (msg.authorMembershipId === me) throw new AppError('forbidden', 'You cannot report your own message.', 403);
		const [fresh] = await tx
			.insert(chatReports)
			.values({ tenantId: m.tenant.id, messageId: msg.id, reporterMembershipId: me })
			.onConflictDoUpdate({
				target: [chatReports.tenantId, chatReports.messageId, chatReports.reporterMembershipId],
				set: { resolvedAt: null, resolvedByUserId: null, outcome: null, createdAt: now() },
				setWhere: sql`${chatReports.resolvedAt} < ${sinceDate(msg.editedAt ?? new Date(0))}`
			})
			.returning({ id: chatReports.id });
		if (!fresh) return [];
		await auditEvent(tx, userCtx(m), 'chat_messages', msg.id, 'chat.report', {
			channel: c.id,
			excerpt: msg.body.slice(0, 200)
		});
		const to = (await holders(tx, 'chat.moderate')).filter((x) => x !== me);
		return notify(
			tx,
			m.tenant.id,
			to,
			{
				category: 'chat',
				title: 'A chat message was reported',
				body: 'Someone reported a chat message. Open Chat reports to review it.',
				link: 'chat/reports'
			},
			m.tenant.slug
		);
	});
	await sendAll(mails);
}

export const chatAttachments: AttachmentRules = {
	async canRead(tx, access, messageId) {
		if (!(await chatOn(tx))) return false;
		const [msg] = await tx
			.select({ channelId: chatMessages.channelId, deleted: chatMessages.deletedAt })
			.from(chatMessages)
			.where(eq(chatMessages.id, messageId));
		if (!msg || msg.deleted) return false;
		const seat = await seatFor(tx, access, msg.channelId).catch(() => null);
		if (!seat) return false;
		return messageIn(tx, seat.channel, seat.seat, messageId).then(
			() => true,
			() => false
		);
	},
	async canEdit() {
		return false;
	}
};

export const memberChannels = (access: Access) =>
	sql`${chatMessages.channelId} in (select cm.channel_id from chat_members cm join chat_channels cc on cc.id = cm.channel_id
		where cm.membership_id = ${access.membershipId}::uuid and ${belongs('cm', 'cc')}
			and (cc.kind not in ('private', 'group') or ${threadAfter('chat_messages', sql.raw('cm.created_at'))}))
		and ${chatMessages.deletedAt} is null`;

export async function seatedChannels(tx: Tx, membershipIds: string[]) {
	if (!membershipIds.length) return new Map<string, string[]>();
	const rows = await tx.execute<{ mid: string; channel: string }>(sql`
		select cm.membership_id as mid, cm.channel_id as channel from chat_members cm
		join chat_channels cc on cc.id = cm.channel_id
		where cm.membership_id = any(${uuids(membershipIds)}) and ${belongs('cm', 'cc')}`);
	return new Map([...Map.groupBy(rows, (r) => r.mid)].map(([mid, list]) => [mid, list.map((r) => r.channel)]));
}

export async function missedChannels(tx: Tx, membershipId: string, since: Date) {
	return tx.execute<{ channel: string; at: string }>(sql`
		select cm.channel_id as channel, x.at from chat_members cm
		join chat_channels cc on cc.id = cm.channel_id
		cross join lateral (
			select floor(extract(epoch from max(m.created_at)) * 1000)::bigint as at from chat_messages m
			where m.tenant_id = cm.tenant_id and m.channel_id = cm.channel_id and m.deleted_at is null
				and m.created_at >= ${since.toISOString()}::timestamptz
				and (cc.kind not in ('private', 'group') or ${threadAfter('m', sql.raw('cm.created_at'))})
		) x
		where cm.membership_id = ${membershipId}::uuid and ${belongs('cm', 'cc')} and x.at is not null`);
}
