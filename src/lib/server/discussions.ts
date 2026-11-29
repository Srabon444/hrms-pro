import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireActiveMember } from './audience';
import { bodySchema, CHAT, chatOn, FORMER, liveNames, removeAndResolve } from './chat';
import {
	candidates,
	chatChannels,
	chatMessages,
	DISCUSSION_TYPES,
	expenseClaims,
	memberships,
	ticketCategories,
	tickets
} from './db/schema';
import { AppError } from './errors';
import { visibleTickets } from './helpdesk';
import { notify, sendAll } from './notifications';
import { projectAttachments } from './projects';
import { hitOrLocal } from './ratelimit';
import { activeAccessOf, can, scopesOf, userCtx, type Access, type requireMember } from './rbac/access';
import { inScope, resolveScope } from './rbac/scope';
import { withTenant, type Tx } from './tenancy';

export type DiscussionType = (typeof DISCUSSION_TYPES)[number];
type Member = ReturnType<typeof requireMember>;
type Provider = {
	column: 'ticketId' | 'projectId' | 'candidateId' | 'expenseClaimId';
	link: (id: string) => string;
	open(tx: Tx, access: Access, id: string): Promise<string[] | null>;
};

const NOTIFY = 10;
const lower = z.uuid().transform((v) => v.toLowerCase());
const missing = () => new AppError('not_found', 'That discussion does not exist.', 404);
const others = (ids: (string | null)[], me: string) => ids.filter((x): x is string => !!x && x !== me);

const PROVIDERS: Record<DiscussionType, Provider> = {
	ticket: {
		column: 'ticketId',
		link: (id) => `helpdesk/${id}`,
		async open(tx, access, id) {
			const [t] = await tx
				.select({ assignee: tickets.assigneeMembershipId })
				.from(tickets)
				.innerJoin(ticketCategories, eq(ticketCategories.id, tickets.categoryId))
				.where(
					and(
						eq(tickets.id, id),
						await visibleTickets(tx, access),
						access.employeeId ? ne(tickets.requesterEmployeeId, access.employeeId) : undefined
					)
				);
			return t ? others([t.assignee], access.membershipId) : null;
		}
	},
	project: {
		column: 'projectId',
		link: (id) => `projects/${id}`,
		async open(tx, access, id) {
			return can(access, 'project.read') && (await projectAttachments.canRead(tx, access, id)) ? [] : null;
		}
	},
	candidate: {
		column: 'candidateId',
		link: (id) => `recruitment/candidates/${id}`,
		async open(tx, access, id) {
			if (!can(access, 'recruitment.read')) return null;
			const [c] = await tx.select({ employeeId: candidates.employeeId }).from(candidates).where(eq(candidates.id, id));
			return c && (!c.employeeId || c.employeeId !== access.employeeId) ? [] : null;
		}
	},
	expense: {
		column: 'expenseClaimId',
		link: (id) => `expenses?discuss=${id}`,
		async open(tx, access, id) {
			const [c] = await tx
				.select({ employeeId: expenseClaims.employeeId, owner: memberships.id })
				.from(expenseClaims)
				.leftJoin(
					memberships,
					and(eq(memberships.employeeId, expenseClaims.employeeId), eq(memberships.status, 'active'))
				)
				.where(eq(expenseClaims.id, id))
				.limit(1);
			if (!c) return null;
			if (c.employeeId !== access.employeeId) {
				const [approve, pay] = await Promise.all([
					resolveScope(tx, access, 'expense.approve'),
					resolveScope(tx, access, 'expense.pay')
				]);
				if (!inScope(approve, c.employeeId) && !inScope(pay, c.employeeId)) return null;
			}
			return others([c.owner], access.membershipId);
		}
	}
};

const inRecord = (type: DiscussionType, id: string) =>
	and(eq(chatChannels.kind, 'record'), eq(chatChannels[PROVIDERS[type].column], id));

async function readers(tx: Tx, type: DiscussionType, id: string, membershipIds: string[]) {
	const people = await activeAccessOf(tx, membershipIds);
	const open = await Promise.all(people.map((a) => PROVIDERS[type].open(tx, a, id)));
	return people.filter((_, i) => open[i]).map((a) => a.membershipId);
}

const moderates = (access: Access) => scopesOf(access, 'chat.moderate').includes('all');

export async function discussionFor(tx: Tx, access: Access, type: DiscussionType, rawId: string | null) {
	const id = lower.safeParse(rawId);
	if (!id.success || !(await chatOn(tx)) || !(await PROVIDERS[type].open(tx, access, id.data))) return null;
	const me = access.membershipId;
	const moderator = moderates(access);
	const rows = await tx
		.select({
			id: chatMessages.id,
			author: chatMessages.authorMembershipId,
			body: chatMessages.body,
			at: chatMessages.createdAt,
			deletedAt: chatMessages.deletedAt
		})
		.from(chatMessages)
		.innerJoin(chatChannels, eq(chatChannels.id, chatMessages.channelId))
		.where(inRecord(type, id.data))
		.orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
		.limit(CHAT.page + 1);
	const names = await liveNames(tx, [...new Set(rows.flatMap((r) => (r.author ? [r.author] : [])))]);
	return {
		recordId: id.data,
		more: rows.length > CHAT.page,
		messages: rows
			.slice(0, CHAT.page)
			.reverse()
			.map((r) => ({
				id: r.id,
				body: r.deletedAt ? null : r.body,
				at: r.at,
				mine: r.author === me,
				author: (r.author && names.get(r.author)) ?? FORMER,
				canRemove: !r.deletedAt && (r.author === me || moderator)
			}))
	};
}

export async function postDiscussion(m: Member, type: DiscussionType, rawId: string, rawBody: string | undefined) {
	const id = lower.safeParse(rawId);
	if (!id.success) throw missing();
	const body = bodySchema.parse(rawBody ?? '');
	const limit = await hitOrLocal('chat-send', m.access.membershipId, CHAT.perMinute, 60_000);
	if (!limit.ok) throw new AppError('rate_limited', 'You are sending messages too fast. Wait a moment.', 429);
	const p = PROVIDERS[type];
	const mails = await withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		await requireActiveMember(tx, m.access.membershipId);
		const owners = await p.open(tx, m.access, id.data);
		if (!owners) throw missing();
		const me = m.access.membershipId;
		const key = `${type}:${id.data}`;
		const [made] = await tx
			.insert(chatChannels)
			.values({ tenantId: m.tenant.id, kind: 'record', sourceKey: key, name: key, [p.column]: id.data })
			.onConflictDoNothing()
			.returning({ id: chatChannels.id });
		const channelId =
			made?.id ??
			(await tx.select({ id: chatChannels.id }).from(chatChannels).where(inRecord(type, id.data)).limit(1))[0].id;
		await tx.insert(chatMessages).values({ tenantId: m.tenant.id, channelId, authorMembershipId: me, body });
		const to = await tx.execute<{ id: string }>(sql`
			select a.id from (
				select author_membership_id as id, max(created_at) as at from chat_messages
				where channel_id = ${channelId}::uuid and author_membership_id is not null group by author_membership_id
				union all select unnest(${`{${owners.join(',')}}`}::uuid[]), 'infinity'::timestamptz
			) a
			join tenant_users tu on tu.membership_id = a.id and tu.membership_status = 'active' and tu.user_status = 'active'
			where a.id <> ${me}::uuid
			group by a.id order by max(a.at) desc limit ${NOTIFY}`);
		return notify(
			tx,
			m.tenant.id,
			await readers(
				tx,
				type,
				id.data,
				to.map((r) => r.id)
			),
			{
				category: 'chat',
				title: 'New message in a discussion',
				body: 'Someone wrote in a discussion you follow.',
				link: p.link(id.data)
			},
			m.tenant.slug
		);
	});
	await sendAll(mails);
}

export async function removeDiscussion(m: Member, type: DiscussionType, rawId: string, rawMessageId: string) {
	const id = lower.safeParse(rawId);
	const messageId = lower.safeParse(rawMessageId);
	if (!id.success || !messageId.success) throw missing();
	await withTenant(userCtx(m), async (tx) => {
		if (!(await chatOn(tx))) throw missing();
		await requireActiveMember(tx, m.access.membershipId);
		if (!(await PROVIDERS[type].open(tx, m.access, id.data))) throw missing();
		const [msg] = await tx
			.select({
				id: chatMessages.id,
				channelId: chatMessages.channelId,
				author: chatMessages.authorMembershipId,
				deletedAt: chatMessages.deletedAt
			})
			.from(chatMessages)
			.innerJoin(chatChannels, eq(chatChannels.id, chatMessages.channelId))
			.where(and(inRecord(type, id.data), eq(chatMessages.id, messageId.data)));
		if (!msg) throw new AppError('not_found', 'That message does not exist.', 404);
		const mine = msg.author === m.access.membershipId;
		if (!mine && !moderates(m.access)) throw new AppError('forbidden', 'You can only remove your own messages.', 403);
		if (msg.deletedAt) return;
		await removeAndResolve(tx, m, msg, !mine);
	});
}
