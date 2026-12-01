import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { TEST_SIGNERS } from './licence-test-preload.mjs';

function testSigningKey(keyClass: keyof typeof TEST_SIGNERS): string {
	const signer = TEST_SIGNERS[keyClass];
	const file = join(tmpdir(), `hrms-portal-test-${signer.kid}.pem`);
	writeFileSync(file, signer.key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
	return `${signer.kid}:${file}`;
}

function swapDb(url: string | undefined, db: string): string {
	if (!url) throw new Error('database url missing from .env');
	const u = new URL(url);
	u.pathname = `/${db}`;
	return u.toString();
}

export function testEnv(db: string, extra: Record<string, string> = {}): Record<string, string> {
	try {
		process.loadEnvFile();
	} catch {
		void 0;
	}
	const e = process.env;
	return {
		DATABASE_URL: swapDb(e.DATABASE_URL, db),
		AUTH_DATABASE_URL: swapDb(e.AUTH_DATABASE_URL, db),
		OWNER_DATABASE_URL: swapDb(e.OWNER_DATABASE_URL, db),
		PORTAL_DATABASE_URL: swapDb(e.OWNER_DATABASE_URL, `${db}_portal`),
		PORTAL_ENC_KEYS: `ptest:${Buffer.alloc(32, 7).toString('base64')}`,
		PORTAL_LICENCE_KEYS: testSigningKey('licence'),
		PORTAL_LEASE_KEYS: testSigningKey('lease'),
		LICENCE_PORTAL_URL: 'http://localhost:4174',
		PORTAL_URL: 'http://localhost:4174',
		PORTAL_SMTP_URL: e.SMTP_URL ?? 'smtp://localhost:51025',
		REDIS_PREFIX: db,
		S3_BUCKET: db.replace(/_/g, '-'),
		TEST_MODE: '1',
		NODE_ENV: 'test',
		LOG_LEVEL: 'warn',
		AI_FAKE: '1',
		AI_PLATFORM_GEMINI: '1',
		GEMINI_API_KEY: 'platform-test-key',
		...extra
	};
}

export async function prepareDatabase(env: Record<string, string>): Promise<void> {
	const owner = new URL(env.OWNER_DATABASE_URL);
	const db = owner.pathname.slice(1);
	if (!/^hrms_[a-z0-9_]+$/.test(db) || db === 'hrms') throw new Error(`refusing to reset database ${db}`);
	owner.pathname = '/postgres';
	const admin = postgres(owner.toString(), { max: 1, onnotice: () => {} });
	try {
		await admin.unsafe(`drop database if exists ${db} with (force)`);
		await admin.unsafe(`drop database if exists ${db}_portal with (force)`);
		await admin.unsafe(`create database ${db}`);
		await admin.unsafe(`create database ${db}_portal`);
	} finally {
		await admin.end();
	}
	Object.assign(process.env, env);
	const { migrateDatabase } = await import('../src/lib/server/db/migrate');
	const { ensureBucket } = await import('../src/lib/server/storage');
	const { closePools } = await import('../src/lib/server/db');
	const { installTestLicence } = await import('./licence');
	const { closePortalPool, migratePortal } = await import('../src/lib/server/portal/db');
	try {
		await migratePortal();
		await closePortalPool();
		await migrateDatabase();
		await ensureBucket();
		await installTestLicence();
	} finally {
		await closePools();
	}
}
