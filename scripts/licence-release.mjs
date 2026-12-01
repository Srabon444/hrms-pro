import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HOOK = 'src/lib/server/licence-test-hook.ts';
const STUB = `export type TestKey = { kid: string; class: 'licence' | 'lease'; key: string };
export const testKeys = (): TestKey[] => [];
export const testKeysLoaded = (): boolean => false;
`;
const stubbed = () => readFileSync(HOOK, 'utf8') === STUB;
const fail = (message) => {
	console.error(message);
	process.exit(1);
};

function* files(dir) {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) yield* files(path);
		else yield path;
	}
}

async function markers() {
	if (!existsSync('tests/licence-test-preload.mjs')) fail('The release check needs tests/licence-test-preload.mjs.');
	await import('../tests/licence-test-preload.mjs');
	const keys = globalThis[Symbol.for('hrms.licence.test-keys')].map((k) => Buffer.from(k.key, 'base64url'));
	return [
		...['hrms.licence.test-keys', 'hrms-test-key:'].map((t) => Buffer.from(t)),
		...keys.flatMap((der) => [Buffer.from(der.toString('base64url')), der, der.subarray(-32)]),
		...keys.map((der) => Buffer.from([...der.subarray(-32)].join(',')))
	];
}

const mode = process.argv[2];
if (mode === 'prepare') writeFileSync(HOOK, STUB);
else if (mode === 'guard') {
	if (!stubbed() && process.env.HRMS_E2E_BUILD !== '1')
		fail('npm run build makes a release build: run npm run release:prepare first, or npm run build:e2e for tests.');
} else if (mode === 'check') {
	if (!stubbed()) fail(`${HOOK} is not the release stub.`);
	const needles = await markers();
	for (const dir of ['build', 'src'])
		for (const path of files(dir)) {
			if (/\.(test|spec)\.[cm]?[jt]s$/.test(path)) continue;
			const bytes = readFileSync(path);
			if (needles.some((n) => bytes.includes(n))) fail(`${path} contains test licence key material.`);
		}
	console.error('release check passed');
} else fail('usage: licence-release.mjs prepare|guard|check');
