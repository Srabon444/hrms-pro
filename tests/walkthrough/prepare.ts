import { execFileSync } from 'node:child_process';
import { prepareDatabase } from '../env';
import { walkEnv } from './env';

if ((process.env.SEED_PASSWORD ?? '').length < 10) throw new Error('Set SEED_PASSWORD (10 or more characters).');
await prepareDatabase(walkEnv);
execFileSync('node', ['--import', './tests/licence-test-preload.mjs', '--import', 'tsx', 'src/cli.ts', 'seed'], {
	env: { ...process.env, ...walkEnv },
	stdio: ['ignore', 'ignore', 'inherit']
});
