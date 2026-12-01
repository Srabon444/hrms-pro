import { defineConfig, devices } from '@playwright/test';
import { E2E_PORTAL_PORT, E2E_PORTAL_URL, E2E_URL, e2eEnv } from './tests/e2e/env';

export default defineConfig({
	testDir: 'tests/e2e',
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI
		? [['list'], ['github'], ['html', { open: 'never' }], ['json', { outputFile: 'e2e-results.json' }]]
		: 'list',
	use: { baseURL: E2E_URL, trace: 'retain-on-failure' },
	projects: [
		{ name: 'chromium', use: { ...devices['Desktop Chrome'] }, testIgnore: /licence-restricted\.spec\.ts/ },
		{
			name: 'licence-restricted',
			use: { ...devices['Desktop Chrome'] },
			testMatch: /licence-restricted\.spec\.ts/,
			dependencies: ['chromium']
		}
	],
	webServer: [
		{
			command: 'npm run build:e2e && node --import ./tests/licence-test-preload.mjs build',
			url: `${E2E_URL}/healthz`,
			reuseExistingServer: !process.env.CI,
			timeout: 180_000,
			env: { ...(process.env as Record<string, string>), ...e2eEnv }
		},
		{
			command: 'node --import tsx tests/e2e/prepare-db.ts && npm run worker',
			wait: { stdout: /worker ready/ },
			reuseExistingServer: !process.env.CI,
			timeout: 60_000,
			env: { ...(process.env as Record<string, string>), ...e2eEnv, LOG_LEVEL: 'info' }
		},
		{
			command: 'node --import ./tests/licence-test-preload.mjs build',
			url: `${E2E_PORTAL_URL}/portal/healthz`,
			reuseExistingServer: !process.env.CI,
			timeout: 60_000,
			env: {
				...(process.env as Record<string, string>),
				...e2eEnv,
				APP_ROLE: 'portal',
				PORT: String(E2E_PORTAL_PORT),
				ORIGIN: E2E_PORTAL_URL
			}
		}
	]
});
