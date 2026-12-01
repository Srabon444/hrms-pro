import { instanceEndpoint } from '#lib/server/portal/api.ts';
import { requestMove } from '#lib/server/portal/confirmations.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = instanceEndpoint('move', requestMove);
