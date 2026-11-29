import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TEST_SIGNERS } from '../../../../tests/licence-test-preload.mjs';
import { testLicence } from '../../../../tests/licence';
import { signLicence } from '../licence';
import { parseSigners } from './signing';

const dir = mkdtempSync(join(tmpdir(), 'portal-keys-'));
const pemFile = (name: string, key: import('node:crypto').KeyObject) => {
	const file = join(dir, `${name}.pem`);
	writeFileSync(file, key.export({ type: 'pkcs8', format: 'pem' }));
	return file;
};
const next = generateKeyPairSync('ed25519').privateKey;
const registry = (globalThis as Record<symbol, { kid: string; class: string; key: string }[]>)[
	Symbol.for('hrms.licence.test-keys')
];
registry.push({
	kid: 't2',
	class: 'licence',
	key: createPublicKey(next).export({ type: 'spki', format: 'der' }).toString('base64url')
});
const t1 = pemFile('t1', TEST_SIGNERS.licence.key);
const t2 = pemFile('t2', next);

describe('portal signing keys', () => {
	it('loads one or two trusted licence keys and dual-signs with both', () => {
		expect(parseSigners(`t1:${t1}`).map((s) => s.kid)).toEqual(['t1']);
		const both = parseSigners(` t1:${t1} , t2:${t2} `);
		const doc = signLicence(testLicence('a'.repeat(43)), both);
		expect(doc.split('.')).toHaveLength(4);
		expect(
			doc
				.split('.')
				.slice(2)
				.map((p) => p.split(':')[0])
		).toEqual(['t1', 't2']);
	});

	it('refuses a missing, unknown, wrong-class, mismatched, repeated or third key', () => {
		const other = pemFile('other', generateKeyPairSync('ed25519').privateKey);
		const lease = pemFile('lease', TEST_SIGNERS.lease.key);
		expect(() => parseSigners(undefined)).toThrow(/one or two/);
		expect(() => parseSigners(`zz:${t1}`)).toThrow(/zz is not a licence key/);
		expect(() => parseSigners(`te1:${lease}`)).toThrow(/te1 is not a licence key/);
		expect(() => parseSigners(`${t1}`)).toThrow(/not a licence key/);
		expect(() => parseSigners(`t1:${other}`)).toThrow(/does not match/);
		expect(() => parseSigners(`t1:${t1},t1:${t1}`)).toThrow(/repeats/);
		expect(() => parseSigners(`t1:${t1},t2:${t2},t1:${t1}`)).toThrow(/one or two/);
	});
});
