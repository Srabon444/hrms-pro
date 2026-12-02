import { spawn } from 'node:child_process';
import { LOAD_PORT, loadEnv } from './env';

const env = { ...process.env, ...loadEnv };
const preload = ['--import', './tests/licence-test-preload.mjs'];
const instances = Number(process.env.LOAD_INSTANCES ?? 1);
const start = (args: string[], extra = {}) =>
	spawn('node', args, { env: { ...env, ...extra }, stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 1));
for (let i = 0; i < instances; i++) start([...preload, 'build'], { PORT: String(LOAD_PORT + i) });
start([...preload, '--import', 'tsx', 'src/worker.ts']);
