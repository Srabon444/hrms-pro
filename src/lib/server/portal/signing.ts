import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AppError } from '../errors';
import { licenceKeys } from '../licence-keys';
import { portalConfig } from './config';

export type Signer = { kid: string; key: KeyObject };

const spki = (key: KeyObject) =>
	(key.type === 'private' ? createPublicKey(key) : key).export({ type: 'spki', format: 'der' }).toString('base64url');

let cached: Signer[] | undefined;

export function parseSigners(spec: string | undefined): Signer[] {
	const entries = (spec ?? '')
		.split(',')
		.map((e) => e.trim())
		.filter(Boolean);
	if (!entries.length || entries.length > 2)
		throw new Error('PORTAL_LICENCE_KEYS needs one or two kid:/path/to/key.pem');
	const ring = licenceKeys();
	const signers = entries.map((entry) => {
		const at = entry.indexOf(':');
		const kid = entry.slice(0, at);
		const known = ring.get(kid);
		if (at < 1 || !known || known.class !== 'licence')
			throw new Error(`PORTAL_LICENCE_KEYS: ${kid || entry} is not a licence key this release trusts`);
		const key = createPrivateKey(readFileSync(entry.slice(at + 1)));
		if (spki(key) !== spki(known.key)) throw new Error(`PORTAL_LICENCE_KEYS: the key file for ${kid} does not match`);
		return { kid, key };
	});
	if (new Set(signers.map((s) => s.kid)).size !== signers.length) throw new Error('PORTAL_LICENCE_KEYS: a kid repeats');
	return signers;
}

export function licenceSigners(): Signer[] {
	if (cached) return cached;
	try {
		cached = parseSigners(portalConfig().PORTAL_LICENCE_KEYS);
	} catch (err) {
		throw new AppError('no_signing_key', `The portal cannot sign licences: ${(err as Error).message}.`, 503);
	}
	return cached;
}
