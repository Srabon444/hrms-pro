import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { decrypt, encrypt } from './auth/crypto';
import { authPool, ownerPool } from './db';
import { instance } from './db/schema';
import { AppError } from './errors';

const AAD = 'instance-key';

const spki = (key: KeyObject) => createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64url');
export const instanceIdOf = (publicKey: string) =>
	createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('base64url');
export type Usage = { tenants: number; seats: number };
export const requestCode = (instanceId: string, publicKey: string, usage: Usage) =>
	`HRMSR1.${Buffer.from(JSON.stringify({ instance_id: instanceId, public_key: publicKey, ...usage })).toString('base64url')}`;

function derive(blob: string) {
	try {
		return spki(createPrivateKey(decrypt(blob, undefined, AAD)));
	} catch {
		return '';
	}
}

export async function ensureInstance(): Promise<void> {
	if ((await ownerPool().db.select({ id: instance.id }).from(instance)).length) return;
	const { privateKey } = generateKeyPairSync('ed25519');
	const publicKey = spki(privateKey);
	await ownerPool()
		.db.insert(instance)
		.values({
			id: 1,
			instanceId: instanceIdOf(publicKey),
			publicKey,
			privateKey: encrypt(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), undefined, AAD)
		})
		.onConflictDoNothing();
}

export async function instanceIdentity() {
	const [[row], [usage]] = await Promise.all([
		authPool().db.select().from(instance),
		authPool().sql<Usage[]>`select tenants, seats from licence_usage(null)`
	]);
	if (!row) throw new AppError('not_found', 'This installation has no identity yet. Run the migrate command.', 404);
	if (derive(row.privateKey) !== row.publicKey || instanceIdOf(row.publicKey) !== row.instanceId)
		throw new AppError(
			'conflict',
			'The installation identity does not match its key. Restore APP_ENC_KEYS and the database from the same backup, or contact your vendor.',
			409
		);
	return {
		instanceId: row.instanceId,
		requestCode: requestCode(row.instanceId, row.publicKey, usage),
		...usage
	};
}
