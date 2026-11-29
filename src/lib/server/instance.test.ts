import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RELEASED_ON } from '../version';
import { instanceIdOf, readRequestCode, requestCode } from './instance';

describe('instance identity', () => {
	it('derives the instance id from the public key and packs both into the request code', () => {
		const { publicKey } = generateKeyPairSync('ed25519');
		const der = publicKey.export({ type: 'spki', format: 'der' });
		const pub = der.toString('base64url');
		const id = instanceIdOf(pub);
		expect(id).toBe(createHash('sha256').update(der).digest('base64url'));
		expect(
			instanceIdOf(
				generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
			)
		).not.toBe(id);
		const code = requestCode(id, pub, { tenants: 2, seats: 40 });
		expect(code.startsWith('HRMSR1.')).toBe(true);
		expect(JSON.parse(Buffer.from(code.slice(7), 'base64url').toString())).toEqual({
			instance_id: id,
			public_key: pub,
			tenants: 2,
			seats: 40,
			released_on: RELEASED_ON
		});
	});

	it('reads a request code back and refuses one whose id does not match its key', () => {
		const pub = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
		const other = generateKeyPairSync('ed25519')
			.publicKey.export({ type: 'spki', format: 'der' })
			.toString('base64url');
		const id = instanceIdOf(pub);
		expect(readRequestCode(` ${requestCode(id, pub, { tenants: 1, seats: 9 })}\n`)).toEqual({
			instance_id: id,
			public_key: pub,
			tenants: 1,
			seats: 9,
			released_on: RELEASED_ON
		});
		const pack = (o: object) => `HRMSR1.${Buffer.from(JSON.stringify(o)).toString('base64url')}`;
		const good = { instance_id: id, public_key: pub, tenants: 1, seats: 9, released_on: RELEASED_ON };
		for (const code of [
			requestCode(id, other, { tenants: 1, seats: 9 }),
			pack({ ...good, extra: 1 }),
			pack({ ...good, seats: -1 }),
			'HRMSR1.not json',
			'HRMSR1.e30',
			`HRMSR2.${requestCode(id, pub, { tenants: 1, seats: 9 }).slice(7)}`,
			`${requestCode(id, pub, { tenants: 1, seats: 9 })}.x`
		])
			expect(() => readRequestCode(code), code).toThrow(/not a licence request code/);
	});
});
