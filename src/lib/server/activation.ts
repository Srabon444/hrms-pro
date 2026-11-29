import { z } from 'zod';

export const ACTIVATE_PATH = '/portal/api/v1/activate';
export const SIGNATURE_HEADER = 'x-hrms-signature';
export const ACTIVATE_MAX_BYTES = 4096;
export const ACTIVATION_CODE = /^HRMSC1\.[A-Za-z0-9_-]{24}$/;

export const activateRequest = z.strictObject({
	code: z.string().regex(ACTIVATION_CODE),
	instance_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
	public_key: z.string().regex(/^[A-Za-z0-9_-]{40,200}$/),
	app_url: z.url({ protocol: /^https?$/ }).max(500),
	app_version: z.string().max(40),
	sent_at: z.iso.datetime({ offset: true })
});
export type ActivateRequest = z.infer<typeof activateRequest>;

export const activateAnswer = z.strictObject({
	lease: z.string().min(1).max(60_000),
	token: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
});
export type ActivateAnswer = z.infer<typeof activateAnswer>;
