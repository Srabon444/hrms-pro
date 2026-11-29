import { z } from 'zod';
import { parseKeyRing, type KeyRing } from '../auth/crypto';

const schema = z.object({
	NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
	PORTAL_DATABASE_URL: z.string().url(),
	PORTAL_ENC_KEYS: z.string().min(10),
	PORTAL_LICENCE_KEYS: z.string().optional(),
	PORTAL_LEASE_KEYS: z.string().optional(),
	PORTAL_REVOKED_KIDS: z
		.string()
		.default('')
		.transform((v) =>
			v
				.split(',')
				.map((k) => k.trim())
				.filter(Boolean)
		)
		.pipe(z.array(z.string().regex(/^[a-z0-9]{1,16}$/)).max(16))
});

let cached: (z.infer<typeof schema> & { ring: KeyRing }) | undefined;

export function portalConfig() {
	if (cached) return cached;
	const parsed = schema.safeParse(process.env);
	if (!parsed.success)
		throw new Error(
			`Invalid portal configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
		);
	cached = { ...parsed.data, ring: parseKeyRing(parsed.data.PORTAL_ENC_KEYS) };
	return cached;
}

export function appRole(): 'app' | 'portal' {
	const role = process.env.APP_ROLE ?? 'app';
	if (role !== 'app' && role !== 'portal') throw new Error(`APP_ROLE must be app or portal, not "${role}"`);
	return role;
}
