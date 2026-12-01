import { z } from 'zod';

export const ACTIVATE_PATH = '/portal/api/v1/activate';
export const HEARTBEAT_PATH = '/portal/api/v1/heartbeat';
export const MOVE_PATH = '/portal/api/v1/move';
export const SIGNATURE_HEADER = 'x-hrms-signature';
export const ACTIVATE_MAX_BYTES = 4096;
export const ACTIVATION_CODE = /^HRMSC1\.[A-Za-z0-9_-]{24}$/;

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const signedBy = {
	instance_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
	public_key: z.string().regex(/^[A-Za-z0-9_-]{40,200}$/),
	app_url: z.url({ protocol: /^https?$/ }).max(500),
	app_version: z.string().max(40),
	sent_at: z.iso.datetime({ offset: true })
};

export const activateRequest = z.strictObject({ code: z.string().regex(ACTIVATION_CODE), ...signedBy });

export const heartbeatRequest = z.strictObject({
	licence_id: z.uuid(),
	token: z.string().regex(TOKEN),
	request_id: z.uuid(),
	seq: z.int().min(1).max(1_000_000_000).optional(),
	seats: z.int().min(0).max(100_000_000),
	...signedBy
});
export type HeartbeatRequest = z.infer<typeof heartbeatRequest>;

export const moveRequest = z.strictObject({ licence_id: z.uuid(), ...signedBy });
export type MoveRequest = z.infer<typeof moveRequest>;
export const moveAnswer = z.strictObject({ sent_to: z.string().max(300) });

export const activateAnswer = z.strictObject({
	lease: z.string().min(1).max(60_000),
	token: z.string().regex(TOKEN)
});
export type ActivateAnswer = z.infer<typeof activateAnswer>;
