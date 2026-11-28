import { sql } from 'drizzle-orm';
import { check, date, index, pgTable, smallint, text, unique, uuid } from 'drizzle-orm/pg-core';
import { tenantBase, tenantKey, tfk } from './_helpers';
import { employees } from './org';

export const attritionScores = pgTable(
	'attrition_scores',
	{
		...tenantBase(),
		employeeId: uuid().notNull(),
		score: smallint().notNull(),
		factors: text().array().notNull(),
		computedOn: date({ mode: 'string' }).notNull()
	},
	(t) => [
		tenantKey('attrition_scores', t),
		tfk('attrition_scores_employee_fk', t, t.employeeId, employees, 'cascade'),
		unique('attrition_scores_employee_uq').on(t.tenantId, t.employeeId),
		index('attrition_scores_score_idx').on(t.tenantId, t.score),
		check('attrition_scores_score_ck', sql`${t.score} between 0 and 100`)
	]
);
