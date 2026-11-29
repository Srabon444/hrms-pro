import { randomUUID } from 'node:crypto';
import { FEATURES, installLicence, signLicence, type Licence } from '../src/lib/server/licence';
import { instanceKey } from '../src/lib/server/instance';
import { TEST_SIGNERS } from './licence-test-preload.mjs';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

export function testLicence(instanceId: string, over: Partial<Licence> = {}): Licence {
	const now = Date.now();
	return {
		v: 1,
		id: randomUUID(),
		version: 1,
		customer: 'Test install',
		plan: 'test',
		kind: 'subscription',
		mode: 'offline',
		scope: 'instance',
		instance_id: instanceId,
		issued_at: iso(now - DAY),
		starts_at: iso(now - DAY),
		expires_at: iso(now + 360 * DAY),
		updates_until: null,
		seats: 1_000_000,
		modules: '*',
		suites: '*',
		features: [...FEATURES],
		max_tenants: 100_000,
		host: false,
		grace_days: 14,
		lease_days: 30,
		...over
	};
}

export const signTest = (payload: Licence) => signLicence(payload, [TEST_SIGNERS.licence]);

export async function installTestLicence(): Promise<void> {
	const { instanceId } = await instanceKey();
	await installLicence(signTest(testLicence(instanceId)), null);
}

export async function withLicence(over: Partial<Licence>, run: () => Promise<void>): Promise<void> {
	const { instanceId } = await instanceKey();
	await installLicence(signTest(testLicence(instanceId, over)), null);
	try {
		await run();
	} finally {
		await installTestLicence();
	}
}

export const whileRestricted = (run: () => Promise<void>) => withLicence({ host: true }, run);
