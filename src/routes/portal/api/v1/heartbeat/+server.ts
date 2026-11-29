import { heartbeat } from '#lib/server/portal/activations.ts';
import { instanceEndpoint } from '#lib/server/portal/api.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = instanceEndpoint('heartbeat', heartbeat);
