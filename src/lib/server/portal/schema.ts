import { sql } from 'drizzle-orm';
import { bigint, bigserial, check, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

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
