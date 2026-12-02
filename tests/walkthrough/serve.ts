import { spawn } from 'node:child_process';
import { WALK_PORTAL_PORT, WALK_PORTAL_URL, walkEnv } from './env';

const preload = ['--import', './tests/licence-test-preload.mjs'];
const start = (args: string[], extra = {}) =>
	spawn('node', args, { env: { ...process.env, ...walkEnv, ...extra }, stdio: 'inherit' }).on('exit', (code) =>
		process.exit(code ?? 1)
	);
start([...preload, 'build']);
start([...preload, '--import', 'tsx', 'src/worker.ts']);
start([...preload, 'build'], { APP_ROLE: 'portal', PORT: String(WALK_PORTAL_PORT), ORIGIN: WALK_PORTAL_URL });
