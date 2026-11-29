import { createPublicKey, type KeyObject } from 'node:crypto';
import { testKeys, type TestKey } from './licence-test-hook';

export type KeyClass = TestKey['class'];

const PRODUCTION: TestKey[] = [
	{ kid: 'p1', class: 'licence', key: 'MCowBQYDK2VwAyEA09p5d6xk-rIgj15rwV2Pf4-VK-Br0-BxZTSnX6ZruqQ' },
	{ kid: 'e1', class: 'lease', key: 'MCowBQYDK2VwAyEAOJn22dyAFPTWl5di6w1pgk52th40SSapepcwjwpqhLY' }
];

export function licenceKeys(): Map<string, { class: KeyClass; key: KeyObject }> {
	const taken = new Set(PRODUCTION.map((k) => k.kid));
	return new Map(
		[...PRODUCTION, ...testKeys().filter((k) => !taken.has(k.kid))].map((k) => [
			k.kid,
			{ class: k.class, key: createPublicKey({ key: Buffer.from(k.key, 'base64url'), format: 'der', type: 'spki' }) }
		])
	);
}
