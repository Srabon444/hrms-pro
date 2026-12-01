import { sql } from 'drizzle-orm';
import {
	type AnyPgColumn,
	bigint,
	bigserial,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid
} from 'drizzle-orm/pg-core';
import type { Licence } from '../licence';

const tstz = () => timestamp({ withTimezone: true, mode: 'date' });

export const STAFF_ROLES = ['issuer', 'approver', 'admin'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const staff = pgTable(
	'staff',
	{
		id: uuid().primaryKey().defaultRandom(),
		email: text().notNull().unique(),
		name: text().notNull(),
		roles: text().array().$type<StaffRole[]>().notNull(),
		passwordHash: text(),
		totpSecretEnc: text().notNull(),
		totpLastStep: bigint({ mode: 'number' }),
		recoveryCodes: jsonb()
			.$type<string[]>()
			.notNull()
			.default(sql`'[]'::jsonb`),
		setupTokenHash: text().unique(),
		setupExpiresAt: tstz(),
		failedLogins: integer().notNull().default(0),
		lockedUntil: tstz(),
		disabledAt: tstz(),
		createdAt: tstz().notNull().defaultNow()
	},
	(t) => [
		check('staff_email_lower', sql`${t.email} = lower(${t.email})`),
		check(
			'staff_roles_known',
			sql`${t.roles} <@ array['issuer','approver','admin']::text[] and cardinality(${t.roles}) > 0`
		)
	]
);

export const staffSessions = pgTable(
	'staff_sessions',
	{
		tokenHash: text().primaryKey(),
		staffId: uuid()
			.notNull()
			.references(() => staff.id, { onDelete: 'cascade' }),
		verifiedAt: tstz(),
		createdAt: tstz().notNull().defaultNow(),
		expiresAt: tstz().notNull()
	},
	(t) => [index().on(t.staffId)]
);

export const audit = pgTable('audit', {
	id: bigserial({ mode: 'number' }).primaryKey(),
	at: tstz().notNull().defaultNow(),
	staffId: uuid(),
	action: text().notNull(),
	target: text().notNull().default(''),
	meta: jsonb()
		.$type<Record<string, unknown>>()
		.notNull()
		.default(sql`'{}'::jsonb`),
	prev: text().notNull().default(''),
	hash: text().notNull().default('')
});

export const customers = pgTable(
	'customers',
	{
		id: uuid().primaryKey().defaultRandom(),
		name: text().notNull(),
		contact: text().notNull().default(''),
		createdAt: tstz().notNull().defaultNow()
	},
	(t) => [uniqueIndex('customers_name_key').on(sql`lower(${t.name})`)]
);

export const licences = pgTable(
	'licences',
	{
		id: uuid().primaryKey(),
		customerId: uuid()
			.notNull()
			.references(() => customers.id),
		scope: text().$type<Licence['scope']>().notNull(),
		instanceId: text().notNull(),
		tenantId: uuid(),
		movedFrom: uuid().references((): AnyPgColumn => licences.id),
		revokedAt: tstz(),
		createdAt: tstz().notNull().defaultNow()
	},
	(t) => [
		index().on(t.customerId),
		check('licences_scope_known', sql`${t.scope} in ('instance','tenant')`),
		uniqueIndex('licences_one_live')
			.on(t.instanceId, t.scope, sql`coalesce(${t.tenantId}::text, '')`)
			.where(sql`${t.revokedAt} is null`)
	]
);

export type RequestFacts = { tenants: number; seats: number; released_on: string };
export const VERSION_STATUSES = ['pending', 'signed', 'rejected'] as const;

export const licenceVersions = pgTable(
	'licence_versions',
	{
		id: uuid().primaryKey().defaultRandom(),
		licenceId: uuid()
			.notNull()
			.references(() => licences.id),
		version: integer().notNull(),
		status: text().$type<(typeof VERSION_STATUSES)[number]>().notNull(),
		payload: jsonb().$type<Licence>().notNull(),
		request: jsonb().$type<RequestFacts>(),
		needsApproval: boolean().notNull(),
		clockReset: boolean().notNull().default(false),
		document: text(),
		documentHash: text(),
		requestedBy: uuid().references(() => staff.id),
		requestedAt: tstz().notNull().defaultNow(),
		decidedBy: uuid().references(() => staff.id),
		decidedAt: tstz()
	},
	(t) => [
		unique().on(t.licenceId, t.version),
		uniqueIndex('licence_versions_one_pending')
			.on(t.licenceId)
			.where(sql`${t.status} = 'pending'`),
		index().on(t.decidedBy, t.decidedAt),
		check('licence_versions_status_known', sql`${t.status} in ('pending','signed','rejected')`),
		check(
			'licence_versions_signed_has_document',
			sql`(${t.status} = 'signed') = (${t.document} is not null and ${t.documentHash} is not null)`
		)
	]
);

export const activations = pgTable(
	'activations',
	{
		id: uuid().primaryKey(),
		licenceId: uuid()
			.notNull()
			.references(() => licences.id),
		codeHash: text().notNull().unique(),
		createdBy: uuid().references(() => staff.id),
		createdAt: tstz().notNull().defaultNow(),
		expiresAt: tstz().notNull(),
		instanceId: text(),
		appUrl: text(),
		appVersion: text(),
		seq: integer(),
		lease: text(),
		tokenSealed: text(),
		activatedAt: tstz(),
		revokedAt: tstz(),
		lastSeenAt: tstz(),
		lastSeats: integer(),
		divergedAt: tstz(),
		cloneUntil: tstz(),
		pendingUrl: text(),
		rebindSince: tstz(),
		restoreConfirmedAt: tstz(),
		restoredAt: tstz()
	},
	(t) => [
		index().on(t.licenceId),
		check(
			'activations_used',
			sql`(${t.activatedAt} is null) = (${t.lease} is null) and (${t.lease} is null) = (${t.tokenSealed} is null) and (${t.lease} is null) = (${t.seq} is null) and (${t.lease} is null) = (${t.instanceId} is null)`
		)
	]
);

export const LINEAGES = ['primary', 'clone'] as const;

export const activationTokens = pgTable(
	'activation_tokens',
	{
		hash: text().primaryKey(),
		activationId: uuid()
			.notNull()
			.references(() => activations.id),
		lineage: text().$type<(typeof LINEAGES)[number]>().notNull(),
		used: boolean().notNull().default(false),
		createdAt: tstz().notNull().defaultNow()
	},
	(t) => [index().on(t.activationId), check('activation_tokens_lineage', sql`${t.lineage} in ('primary','clone')`)]
);

export const heartbeats = pgTable(
	'heartbeats',
	{
		requestId: uuid().primaryKey(),
		activationId: uuid()
			.notNull()
			.references(() => activations.id),
		tokenHash: text().notNull(),
		nextHash: text().notNull(),
		lease: text().notNull(),
		tokenSealed: text().notNull(),
		createdAt: tstz().notNull().defaultNow()
	},
	(t) => [index().on(t.activationId, t.createdAt)]
);

export const CONFIRM_KINDS = ['address', 'restore', 'move'] as const;
export type ConfirmKind = (typeof CONFIRM_KINDS)[number];

export const confirmations = pgTable(
	'confirmations',
	{
		id: uuid().primaryKey().defaultRandom(),
		tokenHash: text().notNull().unique(),
		licenceId: uuid()
			.notNull()
			.references(() => licences.id),
		activationId: uuid().references(() => activations.id),
		kind: text().$type<ConfirmKind>().notNull(),
		detail: text().notNull().default(''),
		sentTo: text().notNull(),
		createdBy: uuid().references(() => staff.id),
		createdAt: tstz().notNull().defaultNow(),
		expiresAt: tstz().notNull(),
		usedAt: tstz()
	},
	(t) => [index().on(t.activationId), check('confirmations_kind_known', sql`${t.kind} in ('address','restore','move')`)]
);
