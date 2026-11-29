import { sql } from 'drizzle-orm';
import { boolean, check, date, index, pgTable, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { citext, tenantBase, tenantKey, tfk, trigramIndex, tstz } from './_helpers';
import { memberships } from './core';
import { expenseClaims } from './expense';
import { tickets } from './helpdesk';
import { projects } from './projects';
import { candidates } from './recruitment';

export const CHAT_KINDS = [
	'dm',
	'group',
	'public',
	'private',
	'department',
	'project',
	'branch',
	'onboarding',
	'record'
] as const;
export const CHAT_SYNCED = ['department', 'project', 'branch', 'onboarding'] as const;
export const CHAT_ROLES = ['member', 'admin'] as const;
export const CHAT_EMOJI = ['👍', '❤️', '😂', '🎉', '😮', '😢', '👀', '✅'] as const;
export const CHAT_REPORT_OUTCOMES = ['removed', 'dismissed'] as const;
export const CHAT_EXPORT_STATUSES = ['pending', 'approved', 'rejected'] as const;
export const DISCUSSION_TYPES = ['ticket', 'project', 'candidate', 'expense'] as const;

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(','));

export const chatChannels = pgTable(
	'chat_channels',
	{
		...tenantBase(),
		kind: text().notNull(),
		name: citext(),
		sourceKey: text(),
		createdByMembershipId: uuid(),
		archivedAt: tstz(),
		ticketId: uuid(),
		projectId: uuid(),
		candidateId: uuid(),
		expenseClaimId: uuid()
	},
	(t) => [
		tenantKey('chat_channels', t),
		tfk('chat_channels_creator_fk', t, t.createdByMembershipId, memberships, 'cascade'),
		tfk('chat_channels_ticket_fk', t, t.ticketId, tickets, 'cascade'),
		tfk('chat_channels_project_fk', t, t.projectId, projects, 'cascade'),
		tfk('chat_channels_candidate_fk', t, t.candidateId, candidates, 'cascade'),
		tfk('chat_channels_expense_fk', t, t.expenseClaimId, expenseClaims, 'cascade'),
		index('chat_channels_ticket_idx')
			.on(t.tenantId, t.ticketId)
			.where(sql`${t.ticketId} is not null`),
		index('chat_channels_project_idx')
			.on(t.tenantId, t.projectId)
			.where(sql`${t.projectId} is not null`),
		index('chat_channels_candidate_idx')
			.on(t.tenantId, t.candidateId)
			.where(sql`${t.candidateId} is not null`),
		index('chat_channels_expense_idx')
			.on(t.tenantId, t.expenseClaimId)
			.where(sql`${t.expenseClaimId} is not null`),
		unique('chat_channels_source_uq').on(t.tenantId, t.kind, t.sourceKey),
		uniqueIndex('chat_channels_name_uq')
			.on(t.tenantId, t.name)
			.where(sql`${t.kind} in ('public','private')`),
		check('chat_channels_kind_ck', sql`${t.kind} in (${list(CHAT_KINDS)})`),
		check('chat_channels_name_ck', sql`(${t.kind} = 'dm') = (${t.name} is null) and length(${t.name}) <= 80`),
		check(
			'chat_channels_source_ck',
			sql`(${t.kind} in (${list([...CHAT_SYNCED, 'dm', 'record'])})) = (${t.sourceKey} is not null)`
		),
		check(
			'chat_channels_record_ck',
			sql`(${t.kind} = 'record') = (num_nonnulls(${t.ticketId}, ${t.projectId}, ${t.candidateId}, ${t.expenseClaimId}) = 1)`
		)
	]
);

export const chatMembers = pgTable(
	'chat_members',
	{
		...tenantBase(),
		channelId: uuid().notNull(),
		membershipId: uuid().notNull(),
		role: text().notNull().default('member'),
		lastReadAt: tstz().notNull().defaultNow(),
		muted: boolean().notNull().default(false)
	},
	(t) => [
		tenantKey('chat_members', t),
		tfk('chat_members_channel_fk', t, t.channelId, chatChannels, 'cascade'),
		tfk('chat_members_membership_fk', t, t.membershipId, memberships, 'cascade'),
		unique('chat_members_uq').on(t.tenantId, t.channelId, t.membershipId),
		index('chat_members_membership_idx').on(t.tenantId, t.membershipId),
		check('chat_members_role_ck', sql`${t.role} in (${list(CHAT_ROLES)})`)
	]
);

export const chatMessages = pgTable(
	'chat_messages',
	{
		...tenantBase(),
		channelId: uuid().notNull(),
		parentId: uuid(),
		authorMembershipId: uuid(),
		body: text().notNull(),
		originalBody: text(),
		mentions: uuid()
			.array()
			.notNull()
			.default(sql`'{}'::uuid[]`),
		editedAt: tstz(),
		deletedAt: tstz(),
		deletedByUserId: uuid()
	},
	(t) => [
		tenantKey('chat_messages', t),
		tfk('chat_messages_channel_fk', t, t.channelId, chatChannels, 'cascade'),
		tfk('chat_messages_author_fk', t, t.authorMembershipId, memberships, 'cascade'),
		tfk('chat_messages_parent_fk', t, t.parentId, { tenantId: t.tenantId, id: t.id }, 'cascade'),
		index('chat_messages_channel_idx').on(t.tenantId, t.channelId, t.createdAt.desc(), t.id.desc()),
		index('chat_messages_author_idx').on(t.tenantId, t.authorMembershipId, t.createdAt),
		index('chat_messages_parent_idx')
			.on(t.tenantId, t.parentId, t.createdAt)
			.where(sql`${t.parentId} is not null`),
		trigramIndex('chat_messages_search_idx', t, t.body),
		check('chat_messages_body_ck', sql`length(${t.body}) between 1 and 4000`),
		check('chat_messages_mentions_ck', sql`cardinality(${t.mentions}) <= 10`),
		check('chat_messages_original_ck', sql`length(${t.originalBody}) between 1 and 4000`)
	]
);

export const chatReactions = pgTable(
	'chat_reactions',
	{
		...tenantBase(),
		messageId: uuid().notNull(),
		membershipId: uuid().notNull(),
		emoji: text().notNull()
	},
	(t) => [
		tenantKey('chat_reactions', t),
		tfk('chat_reactions_message_fk', t, t.messageId, chatMessages, 'cascade'),
		tfk('chat_reactions_membership_fk', t, t.membershipId, memberships, 'cascade'),
		unique('chat_reactions_uq').on(t.tenantId, t.messageId, t.membershipId, t.emoji),
		index('chat_reactions_membership_idx').on(t.tenantId, t.membershipId),
		check('chat_reactions_emoji_ck', sql`${t.emoji} in (${list(CHAT_EMOJI)})`)
	]
);

export const chatReports = pgTable(
	'chat_reports',
	{
		...tenantBase(),
		messageId: uuid().notNull(),
		reporterMembershipId: uuid().notNull(),
		resolvedAt: tstz(),
		resolvedByUserId: uuid(),
		outcome: text()
	},
	(t) => [
		tenantKey('chat_reports', t),
		tfk('chat_reports_message_fk', t, t.messageId, chatMessages, 'cascade'),
		tfk('chat_reports_reporter_fk', t, t.reporterMembershipId, memberships, 'cascade'),
		unique('chat_reports_uq').on(t.tenantId, t.messageId, t.reporterMembershipId),
		index('chat_reports_open_idx')
			.on(t.tenantId, t.createdAt)
			.where(sql`${t.resolvedAt} is null`),
		index('chat_reports_reporter_idx').on(t.tenantId, t.reporterMembershipId),
		check(
			'chat_reports_outcome_ck',
			sql`(${t.resolvedAt} is null) = (${t.outcome} is null) and (${t.outcome} is null or ${t.outcome} in (${list(CHAT_REPORT_OUTCOMES)}))`
		)
	]
);

export const chatExports = pgTable(
	'chat_exports',
	{
		...tenantBase(),
		requestedByMembershipId: uuid().notNull(),
		reason: text().notNull(),
		people: uuid().array().notNull(),
		fromDate: date().notNull(),
		toDate: date().notNull(),
		status: text().notNull().default('pending'),
		decidedByUserId: uuid(),
		decidedAt: tstz()
	},
	(t) => [
		tenantKey('chat_exports', t),
		tfk('chat_exports_requester_fk', t, t.requestedByMembershipId, memberships, 'cascade'),
		index('chat_exports_created_idx').on(t.tenantId, t.createdAt),
		index('chat_exports_requester_idx').on(t.tenantId, t.requestedByMembershipId),
		check('chat_exports_status_ck', sql`${t.status} in (${list(CHAT_EXPORT_STATUSES)})`),
		check('chat_exports_reason_ck', sql`length(${t.reason}) between 10 and 500`),
		check('chat_exports_people_ck', sql`cardinality(${t.people}) between 1 and 50`),
		check('chat_exports_range_ck', sql`${t.toDate} >= ${t.fromDate}`),
		check(
			'chat_exports_decided_ck',
			sql`(${t.status} = 'pending') = (${t.decidedAt} is null) and (${t.decidedAt} is null) = (${t.decidedByUserId} is null)`
		)
	]
);
