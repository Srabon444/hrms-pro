import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { portalConfig } from './config';
import * as schema from './schema';

let pool: { sql: postgres.Sql; db: ReturnType<typeof drizzle<typeof schema>> } | undefined;

export function portalPool() {
	if (pool) return pool;
	const sql = postgres(portalConfig().PORTAL_DATABASE_URL, {
		max: 5,
		idle_timeout: 30,
		connect_timeout: 10,
		onnotice: () => {},
		connection: { application_name: 'hrms-portal' }
	});
	pool = { sql, db: drizzle(sql, { schema, casing: 'snake_case' }) };
	return pool;
}

export async function closePortalPool(): Promise<void> {
	await pool?.sql.end({ timeout: 5 });
	pool = undefined;
}

export async function migratePortal(): Promise<void> {
	const root = (rel: string) => fileURLToPath(new URL(`../../../../${rel}`, import.meta.url));
	await migrate(portalPool().db, { migrationsFolder: root('drizzle-portal') });
	await portalPool().sql.unsafe(await readFile(root('scripts/portal-post-migrate.sql'), 'utf8'));
}
