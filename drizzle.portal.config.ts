import { defineConfig } from 'drizzle-kit';

try {
	process.loadEnvFile();
} catch {
	void 0;
}

export default defineConfig({
	dialect: 'postgresql',
	schema: './src/lib/server/portal/schema.ts',
	out: './drizzle-portal',
	casing: 'snake_case',
	dbCredentials: { url: process.env.PORTAL_DATABASE_URL ?? '' },
	strict: true,
	verbose: false
});
