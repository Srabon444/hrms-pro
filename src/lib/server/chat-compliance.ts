import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditEvent } from './audit';
import { holders, plain, removeAndResolve } from './chat';
import { now } from './clock';
import { MAX_EXPORT_ROWS } from './csv';
import { chatExports, chatMessages, chatReports } from './db/schema';
import { AppError } from './errors';
import { tenantToday } from './lifecycle';
import { notify, sendAll } from './notifications';
import { hitOrLocal } from './ratelimit';
import { scopesOf, userCtx, type Access, type requireMember } from './rbac/access';
import { withTenant, type Tx } from './tenancy';

type Member = ReturnType<typeof requireMember>;

export const EXPORT = { people: 50, days: 366, validDays: 7, perHour: 5, listed: 50, queue: 100, excerpt: 500 };

const uuids = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
const lower = z.uuid().transform((v) => v.toLowerCase());
const gone = () => new AppError('not_found', 'That item does not exist.', 404);
const validMs = EXPORT.validDays * 86_400_000;

function allowed(access: Access, permission: 'chat.moderate' | 'chat.export') {
	if (!scopesOf(access, permission).includes('all'))
		throw new AppError('forbidden', 'You do not have permission to do that.', 403);
}

async function namesOf(tx: Tx, ids: string[]) {
	if (!ids.length) return new Map<string, string>();
	const rows = await tx.execute<{ id: string; name: string; status: string }>(sql`
		select membership_id as id, name, membership_status as status from tenant_users
		where membership_id = any(${uuids(ids)})`);
	return new Map(rows.map((r) => [r.id, r.status === 'active' ? r.name : `${r.name} (left)`]));
}

export async function reportQueue(m: Member) {
	allowed(m.access, 'chat.moderate');
	return withTenant(userCtx(m), async (tx) => {
		const rows = await tx.execute<{
			id: string;
			channel_id: string;
			kind: string;
			name: string | null;
			author: string | null;
			body: string;
			at: string;
			deleted: boolean;
			reports: number;
			first: string;
		}>(sql`
			select x.id, c.id as channel_id, c.kind, c.name, x.author_membership_id as author, left(x.body, ${EXPORT.excerpt}) as body,
				x.created_at as at, x.deleted_at is not null as deleted, r.reports, r.first
			from (select message_id, count(*)::int as reports, min(created_at) as first from chat_reports
				where resolved_at is null group by message_id order by min(created_at) limit ${EXPORT.queue}) r
			join chat_messages x on x.id = r.message_id
			join chat_channels c on c.id = x.channel_id
			order by r.first`);
		const names = await namesOf(tx, [...new Set(rows.flatMap((r) => (r.author ? [r.author] : [])))]);
		return {
			reports: rows.map((r) => ({
				id: r.id,
				where: r.kind === 'dm' ? 'Direct message' : (r.name ?? 'Conversation'),
				private: ['dm', 'group', 'private'].includes(r.kind),
				author: (r.author && names.get(r.author)) ?? 'Former employee',
				body: r.body,
				at: new Date(r.at),
				removed: r.deleted,
				reports: r.reports,
				first: new Date(r.first)
			}))
		};
	});
}

const outcomeSchema = z.enum(['removed', 'dismissed'], { message: 'Pick what to do with the report.' });

export async function resolveReport(m: Member, raw: { messageId?: string; outcome?: string }) {
	allowed(m.access, 'chat.moderate');
	const id = lower.safeParse(raw.messageId);
	if (!id.success) throw gone();
	const outcome = outcomeSchema.parse(raw.outcome);
	return withTenant(userCtx(m), async (tx) => {
		const [msg] = await tx
			.select({ id: chatMessages.id, channelId: chatMessages.channelId })
			.from(chatMessages)
			.where(
				and(
					eq(chatMessages.id, id.data),
					sql`exists (select 1 from chat_reports r where r.message_id = ${chatMessages.id} and r.resolved_at is null)`
				)
			);
		if (!msg) throw gone();
		if (outcome === 'removed') return removeAndResolve(tx, m, msg, true);
		await tx
			.update(chatReports)
			.set({ resolvedAt: now(), resolvedByUserId: m.user.userId, outcome })
			.where(and(eq(chatReports.messageId, msg.id), isNull(chatReports.resolvedAt)));
		await auditEvent(tx, userCtx(m), 'chat_messages', msg.id, 'chat.dismiss', { channel: msg.channelId });
	});
}

export async function exportsPage(m: Member) {
	allowed(m.access, 'chat.export');
	return withTenant(userCtx(m), async (tx) => {
		const me = m.access.membershipId;
		const list = await tx.select().from(chatExports).orderBy(desc(chatExports.createdAt)).limit(EXPORT.listed);
		const people = await tx.execute<{ id: string; name: string; status: string }>(sql`
			select membership_id as id, name, membership_status as status from tenant_users order by name limit 2000`);
		const names = await namesOf(tx, [...new Set(list.flatMap((x) => [x.requestedByMembershipId, ...x.people]))]);
		const at = now().getTime();
		return {
			today: await tenantToday(tx),
			people: people.map((p) => ({ id: p.id, name: p.status === 'active' ? p.name : `${p.name} (left)` })),
			exports: list.map((x) => {
				const mine = x.requestedByMembershipId === me;
				const expired = at - (x.decidedAt ?? x.createdAt).getTime() > validMs;
				return {
					id: x.id,
					requester: names.get(x.requestedByMembershipId) ?? 'Former employee',
					reason: x.reason,
					people: x.people.map((p) => names.get(p) ?? 'Former employee'),
					from: x.fromDate,
					to: x.toDate,
					status: x.status === 'rejected' ? 'rejected' : expired ? 'expired' : x.status,
					at: x.createdAt,
					canDecide: x.status === 'pending' && !mine && !expired,
					canDownload: x.status === 'approved' && mine && !expired
				};
			})
		};
	});
}

const requestSchema = z
	.object({
		reason: z
			.string()
			.trim()
			.min(10, 'Explain why in at least 10 characters.')
			.max(500, 'Keep the reason under 500 characters.')
			.refine(plain, 'The reason cannot contain control characters.')
			.refine((v) => v.replace(/[\s\p{Cf}]/gu, '').length >= 10, 'Explain why in at least 10 characters.'),
		people: z
			.array(lower)
			.min(1, 'Pick at least one person.')
			.max(EXPORT.people, `Pick at most ${EXPORT.people} people.`)
			.transform((ids) => [...new Set(ids)]),
		from: z.iso.date('Enter the start date.'),
		to: z.iso.date('Enter the end date.')
	})
	.refine((r) => r.to >= r.from, 'The end date must be on or after the start date.')
	.refine(
		(r) => Date.parse(r.to) - Date.parse(r.from) < EXPORT.days * 86_400_000,
		`Export at most ${EXPORT.days} days at a time.`
	);

export async function requestExport(m: Member, raw: { reason?: string; people: string[]; from?: string; to?: string }) {
	allowed(m.access, 'chat.export');
	const input = requestSchema.parse(raw);
	const limit = await hitOrLocal('chat-export', m.access.membershipId, EXPORT.perHour, 3_600_000);
	if (!limit.ok) throw new AppError('rate_limited', 'You have asked for a lot of exports. Try again later.', 429);
	const mails = await withTenant(userCtx(m), async (tx) => {
		if (input.from > (await tenantToday(tx)))
			throw new AppError('invalid_range', 'The start date cannot be in the future.', 400);
		const found = await tx.execute<{ id: string }>(sql`
			select id from memberships where id = any(${uuids(input.people)})`);
		if (found.length !== input.people.length)
			throw new AppError('invalid_member', 'Pick people in this organisation.', 400);
		const [row] = await tx
			.insert(chatExports)
			.values({
				tenantId: m.tenant.id,
				requestedByMembershipId: m.access.membershipId,
				reason: input.reason,
				people: input.people,
				fromDate: input.from,
				toDate: input.to
			})
			.returning({ id: chatExports.id });
		const to = (await holders(tx, 'chat.export')).filter((x) => x !== m.access.membershipId);
		return notify(
			tx,
			m.tenant.id,
			to,
			{
				category: 'chat',
				title: 'A chat export needs a second approver',
				body: 'Someone asked to export chat messages for compliance. Review the reason and scope before approving.',
				link: 'chat/exports'
			},
			m.tenant.slug,
			{ ignoreOptOut: true }
		).then((list) => ({ id: row.id, list }));
	});
	await sendAll(mails.list);
	return mails.id;
}

export async function decideExport(m: Member, rawId: string, approve: boolean) {
	allowed(m.access, 'chat.export');
	const id = lower.safeParse(rawId);
	if (!id.success) throw gone();
	const mails = await withTenant(userCtx(m), async (tx) => {
		const [x] = await tx.select().from(chatExports).where(eq(chatExports.id, id.data)).for('update');
		if (!x) throw gone();
		if (x.requestedByMembershipId === m.access.membershipId)
			throw new AppError('self_approval', 'Someone else must approve your export.', 403);
		if (x.status !== 'pending') throw new AppError('decided', 'This export was already decided.', 409);
		if (now().getTime() - x.createdAt.getTime() > validMs)
			throw new AppError('expired', 'This request has expired. Ask for a new export.', 409);
		await tx
			.update(chatExports)
			.set({ status: approve ? 'approved' : 'rejected', decidedByUserId: m.user.userId, decidedAt: now() })
			.where(eq(chatExports.id, x.id));
		return notify(
			tx,
			m.tenant.id,
			[x.requestedByMembershipId],
			{
				category: 'chat',
				title: approve ? 'Your chat export was approved' : 'Your chat export was rejected',
				link: 'chat/exports'
			},
			m.tenant.slug,
			{ ignoreOptOut: true }
		);
	});
	await sendAll(mails);
}

export async function exportFile(m: Member, rawId: string) {
	allowed(m.access, 'chat.export');
	const id = lower.safeParse(rawId);
	if (!id.success) throw gone();
	return withTenant(userCtx(m), async (tx) => {
		const [x] = await tx.select().from(chatExports).where(eq(chatExports.id, id.data));
		if (!x || x.requestedByMembershipId !== m.access.membershipId || x.status !== 'approved') throw gone();
		if (!x.decidedAt || now().getTime() - x.decidedAt.getTime() > validMs)
			throw new AppError('expired', 'This export has expired. Ask for a new one.', 409);
		const rows = await tx.execute<{
			kind: string;
			name: string | null;
			source_key: string | null;
			id: string;
			parent_id: string | null;
			author: string;
			at: string;
			edited: string | null;
			deleted: string | null;
			body: string;
			original: string | null;
		}>(sql`
			with tz as (select coalesce((select timezone from tenant_settings), 'UTC') as name)
			select c.kind, c.name, c.source_key, m.id, m.parent_id, m.author_membership_id as author, m.created_at as at,
				m.edited_at as edited, m.deleted_at as deleted, m.body, m.original_body as original
			from chat_messages m join chat_channels c on c.id = m.channel_id, tz
			where m.author_membership_id = any(${uuids(x.people)})
				and m.created_at >= (${x.fromDate}::date::timestamp at time zone tz.name)
				and m.created_at < ((${x.toDate}::date + 1)::timestamp at time zone tz.name)
			order by m.created_at, m.id
			limit ${MAX_EXPORT_ROWS + 1}`);
		if (rows.length > MAX_EXPORT_ROWS)
			throw new AppError(
				'too_many',
				`A file can hold at most ${MAX_EXPORT_ROWS} messages. Ask for a shorter period.`,
				413
			);
		const dm = [...new Set(rows.flatMap((r) => (r.kind === 'dm' && r.source_key ? r.source_key.split(':') : [])))];
		const names = await namesOf(tx, [...new Set([...x.people, ...dm])]);
		const who = (mid: string) => names.get(mid) ?? 'Former employee';
		const stamp = (v: string | null) => (v ? new Date(v).toISOString() : null);
		await auditEvent(tx, userCtx(m), 'chat_exports', x.id, 'chat.export', { rows: String(rows.length) });
		return {
			fileName: `chat-export-${x.fromDate}-to-${x.toDate}.csv`,
			rows: [
				[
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
				],
				...rows.map((r) => [
					r.kind,
					r.kind === 'dm' ? (r.source_key?.split(':').map(who).join(' & ') ?? '') : (r.name ?? ''),
					r.id,
					r.parent_id,
					who(r.author),
					stamp(r.at),
					stamp(r.edited),
					stamp(r.deleted),
					r.body,
					r.original
				])
			]
		};
	});
}
