import { sql } from 'drizzle-orm';
import { boolean, check, index, pgTable, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { citext, tenantBase, tenantKey, tfk, trigramIndex, tstz } from './_helpers';
import { memberships } from './core';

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

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(','));

export const chatChannels = pgTable(
	'chat_channels',
	{
		...tenantBase(),
		kind: text().notNull(),
		name: citext(),
		sourceKey: text(),
		createdByMembershipId: uuid(),
		archivedAt: tstz()
	},
	(t) => [
		tenantKey('chat_channels', t),
		tfk('chat_channels_creator_fk', t, t.createdByMembershipId, memberships, 'cascade'),
		unique('chat_channels_source_uq').on(t.tenantId, t.kind, t.sourceKey),
		uniqueIndex('chat_channels_name_uq')
			.on(t.tenantId, t.name)
			.where(sql`${t.kind} in ('public','private')`),
		check('chat_channels_kind_ck', sql`${t.kind} in (${list(CHAT_KINDS)})`),
		check('chat_channels_name_ck', sql`(${t.kind} = 'dm') = (${t.name} is null) and length(${t.name}) <= 80`),
		check(
			'chat_channels_source_ck',
			sql`(${t.kind} in (${list([...CHAT_SYNCED, 'dm', 'record'])})) = (${t.sourceKey} is not null)`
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
		authorMembershipId: uuid(),
		body: text().notNull(),
		mentions: uuid()
			.array()
			.notNull()
			.default(sql`'{}'::uuid[]`),
		editedAt: tstz(),
		deletedAt: tstz()
	},
	(t) => [
		tenantKey('chat_messages', t),
		tfk('chat_messages_channel_fk', t, t.channelId, chatChannels, 'cascade'),
		tfk('chat_messages_author_fk', t, t.authorMembershipId, memberships, 'cascade'),
		index('chat_messages_channel_idx').on(t.tenantId, t.channelId, t.createdAt.desc(), t.id.desc()),
		index('chat_messages_author_idx').on(t.tenantId, t.authorMembershipId),
		trigramIndex('chat_messages_search_idx', t, t.body),
		check('chat_messages_body_ck', sql`length(${t.body}) between 1 and 4000`),
		check('chat_messages_mentions_ck', sql`cardinality(${t.mentions}) <= 10`)
	]
);
