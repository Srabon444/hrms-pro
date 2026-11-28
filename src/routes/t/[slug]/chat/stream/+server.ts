import { error } from '@sveltejs/kit';
import { openStream } from '#lib/server/chat-live.ts';
import { actionError } from '#lib/server/http/forms.ts';
import { requireModule } from '#lib/server/modules.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, request }) => {
	const m = await requireModule(locals, 'chat');
	if (locals.membership?.status !== 'active') error(404, 'Not found');
	try {
		return await openStream(m, m.user.sessionId, request.headers.get('last-event-id'));
	} catch (err) {
		const f = actionError(err, locals.requestId);
		error(f.status, f.data.message);
	}
};
