import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const keyFrom = (label) =>
	createPrivateKey({
		key: Buffer.concat([PKCS8, createHash('sha256').update(`hrms-test-key:${label}`).digest()]),
		format: 'der',
		type: 'pkcs8'
	});

export const TEST_SIGNERS = {
	licence: { kid: 't1', key: keyFrom('licence') },
	lease: { kid: 'te1', key: keyFrom('lease') }
};

globalThis[Symbol.for('hrms.licence.test-keys')] = Object.entries(TEST_SIGNERS).map(([cls, s]) => ({
	kid: s.kid,
	class: cls,
	key: createPublicKey(s.key).export({ type: 'spki', format: 'der' }).toString('base64url')
}));
