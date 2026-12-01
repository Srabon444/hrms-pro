import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { RELEASED_ON } from '../version';
import { decrypt, encrypt } from './auth/crypto';
import { authPool, ownerPool } from './db';
import { instance } from './db/schema';
import { z } from 'zod';
import { AppError } from './errors';

const AAD = 'instance-key';

const spki = (key: KeyObject) => createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64url');
export const instanceIdOf = (publicKey: string) =>
	createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('base64url');
export type Usage = { tenants: number; seats: number };
export const requestCode = (instanceId: string, publicKey: string, usage: Usage) =>
	`HRMSR1.${Buffer.from(
		JSON.stringify({ instance_id: instanceId, public_key: publicKey, ...usage, released_on: RELEASED_ON })
	).toString('base64url')}`;

const requestSchema = z.strictObject({
	instance_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
	public_key: z.string().regex(/^[A-Za-z0-9_-]{40,200}$/),
	tenants: z.int().min(0).max(10_000_000),
	seats: z.int().min(0).max(100_000_000),
	released_on: z.iso.date()
});
export type LicenceRequest = z.infer<typeof requestSchema>;

export function readRequestCode(code: string): LicenceRequest {
	const bad = () => new AppError('invalid_request_code', 'That is not a licence request code.', 400);
	const [prefix, body, ...rest] = code.trim().split('.');
	if (prefix !== 'HRMSR1' || !body || rest.length || body.length > 2000 || !/^[A-Za-z0-9_-]+$/.test(body)) throw bad();
	let parsed;
	try {
		parsed = requestSchema.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString()));
	} catch {
		throw bad();
	}
	if (!parsed.success || instanceIdOf(parsed.data.public_key) !== parsed.data.instance_id) throw bad();
	return parsed.data;
}

function derive(blob: string) {
	try {
		return spki(createPrivateKey(decrypt(blob, undefined, AAD)));
	} catch {
		return '';
	}
}

export function newIdentity() {
	const { privateKey } = generateKeyPairSync('ed25519');
	const publicKey = spki(privateKey);
	return {
		instanceId: instanceIdOf(publicKey),
		publicKey,
		privateKey: encrypt(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), undefined, AAD)
	};
}

export async function ensureInstance(): Promise<void> {
	if ((await ownerPool().db.select({ id: instance.id }).from(instance)).length) return;
	await ownerPool()
		.db.insert(instance)
		.values({ id: 1, ...newIdentity() })
		.onConflictDoNothing();
}

async function instanceRow() {
	const [row] = await authPool().db.select().from(instance);
	if (!row) throw new AppError('not_found', 'This installation has no identity yet. Run the migrate command.', 404);
	if (derive(row.privateKey) !== row.publicKey || instanceIdOf(row.publicKey) !== row.instanceId)
		throw new AppError(
			'conflict',
			'The installation identity does not match its key. Restore APP_ENC_KEYS and the database from the same backup, or contact your vendor.',
			409
		);
	return row;
}

export async function instanceKey() {
	const row = await instanceRow();
	return { instanceId: row.instanceId, publicKey: row.publicKey };
}

export const INSTANCE_REQUEST_PREFIX = 'HRMSA1';

export async function instanceSigner() {
	const row = await instanceRow();
	const key = createPrivateKey(decrypt(row.privateKey, undefined, AAD));
	return {
		instanceId: row.instanceId,
		publicKey: row.publicKey,
		sign: (body: string) => sign(null, Buffer.from(`${INSTANCE_REQUEST_PREFIX}.${body}`), key).toString('base64url')
	};
}

export async function instanceIdentity() {
	const [key, [usage]] = await Promise.all([
		instanceKey(),
		authPool().sql<Usage[]>`select tenants, seats from licence_usage(null)`
	]);
	return { instanceId: key.instanceId, requestCode: requestCode(key.instanceId, key.publicKey, usage), ...usage };
}
