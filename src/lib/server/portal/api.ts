import { ACTIVATE_MAX_BYTES, SIGNATURE_HEADER, type ActivateAnswer } from '../activation';
import { AppError } from '../errors';
import { limitInstanceCalls } from './activations';

const answer = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

const tooLarge = () => answer({ code: 'too_large', message: 'That request is too large.' }, 413);

export const instanceEndpoint =
	(bucket: 'activate' | 'heartbeat', run: (raw: string, signature: string | null) => Promise<ActivateAnswer>) =>
	async ({ request, getClientAddress }: { request: Request; getClientAddress: () => string }) => {
		try {
			limitInstanceCalls(bucket, getClientAddress());
			if (Number(request.headers.get('content-length') ?? 0) > ACTIVATE_MAX_BYTES) return tooLarge();
			const raw = await request.text();
			if (Buffer.byteLength(raw) > ACTIVATE_MAX_BYTES) return tooLarge();
			return answer(await run(raw, request.headers.get(SIGNATURE_HEADER)));
		} catch (err) {
			if (err instanceof AppError) return answer({ code: err.code, message: err.message }, err.status);
			throw err;
		}
	};
