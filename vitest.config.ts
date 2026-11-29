import { defineConfig } from 'vitest/config';
import { testEnv } from './tests/env.ts';

export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: 'unit',
					include: ['src/**/*.test.ts'],
					environment: 'node',
					setupFiles: ['tests/licence-test-preload.mjs']
				}
			},
			{
				test: {
					name: 'integration',
					include: ['tests/integration/**/*.test.ts'],
					environment: 'node',
					env: testEnv('hrms_test'),
					globalSetup: ['tests/integration/global-setup.ts'],
					setupFiles: ['tests/licence-test-preload.mjs'],
					fileParallelism: false,
					testTimeout: 60_000,
					hookTimeout: 120_000
				}
			}
		]
	}
});
