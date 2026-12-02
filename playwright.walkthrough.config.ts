import { defineConfig, devices } from '@playwright/test';
import { WALK_URL } from './tests/walkthrough/env';

const size = { width: 1440, height: 900 };

export default defineConfig({
	testDir: 'tests/walkthrough',
	outputDir: 'test-results/walkthrough',
	timeout: 30 * 60_000,
	reporter: 'list',
	use: {
		...devices['Desktop Chrome'],
		baseURL: WALK_URL,
		actionTimeout: 15_000,
		navigationTimeout: 15_000,
		viewport: size,
		video: { mode: 'on', size },
		launchOptions: { slowMo: Number(process.env.WALK_SLOWMO ?? 350) }
	},
	webServer: {
		command:
			'node --import tsx tests/walkthrough/prepare.ts && npm run build:e2e && node --import tsx tests/walkthrough/serve.ts',
		url: `${WALK_URL}/healthz`,
		reuseExistingServer: true,
		timeout: 600_000
	}
});
