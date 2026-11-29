import { ACTIVATE_MAX_BYTES, SIGNATURE_HEADER } from '#lib/server/activation.ts';
import { AppError } from '#lib/server/errors.ts';
import { activate, limitActivation } from '#lib/server/portal/activations.ts';
import type { RequestHandler } from './$types';

const answer = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

const tooLarge = () => answer({ code: 'too_large', message: 'That activation request is too large.' }, 413);

export const POST: RequestHandler = async ({ request, getClientAddress }) => {
	try {
		limitActivation(getClientAddress());
		if (Number(request.headers.get('content-length') ?? 0) > ACTIVATE_MAX_BYTES) return tooLarge();
		const raw = await request.text();
		if (Buffer.byteLength(raw) > ACTIVATE_MAX_BYTES) return tooLarge();
		return answer(await activate(raw, request.headers.get(SIGNATURE_HEADER)));
	} catch (err) {
		if (err instanceof AppError) return answer({ code: err.code, message: err.message }, err.status);
		throw err;
	}
};
