import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AppError } from '../errors';
import { licenceKeys, type KeyClass } from '../licence-keys';
import { portalConfig } from './config';

export type Signer = { kid: string; key: KeyObject };

const spki = (key: KeyObject) =>
	(key.type === 'private' ? createPublicKey(key) : key).export({ type: 'spki', format: 'der' }).toString('base64url');

const ENV = { licence: 'PORTAL_LICENCE_KEYS', lease: 'PORTAL_LEASE_KEYS' } as const;

export function parseSigners(spec: string | undefined, keyClass: KeyClass = 'licence'): Signer[] {
	const env = ENV[keyClass];
	const entries = (spec ?? '')
		.split(',')
		.map((e) => e.trim())
		.filter(Boolean);
	if (!entries.length || entries.length > 2) throw new Error(`${env} needs one or two kid:/path/to/key.pem`);
	const ring = licenceKeys();
	const signers = entries.map((entry) => {
		const at = entry.indexOf(':');
		const kid = entry.slice(0, at);
		const known = ring.get(kid);
		if (at < 1 || !known || known.class !== keyClass)
			throw new Error(`${env}: ${kid || entry} is not a ${keyClass} key this release trusts`);
		const key = createPrivateKey(readFileSync(entry.slice(at + 1)));
		if (spki(key) !== spki(known.key)) throw new Error(`${env}: the key file for ${kid} does not match`);
		return { kid, key };
	});
	if (new Set(signers.map((s) => s.kid)).size !== signers.length) throw new Error(`${env}: a kid repeats`);
	return signers;
}

const cached = new Map<KeyClass, Signer[]>();

function signersOf(keyClass: KeyClass, what: string): Signer[] {
	const hit = cached.get(keyClass);
	if (hit) return hit;
	try {
		const signers = parseSigners(portalConfig()[ENV[keyClass]], keyClass);
		cached.set(keyClass, signers);
		return signers;
	} catch (err) {
		throw new AppError('no_signing_key', `The portal cannot sign ${what}: ${(err as Error).message}.`, 503);
	}
}

export const licenceSigners = () => signersOf('licence', 'licences');
export const leaseSigners = () => signersOf('lease', 'leases');
