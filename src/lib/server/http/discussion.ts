import { fail, type RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { postDiscussion, removeDiscussion, type DiscussionType } from '../discussions';
import { requireMember } from '../rbac/access';
import { formFields } from './employee-form';
import { actionError } from './forms';

const run = async (event: RequestEvent, step: (form: Record<string, string>) => Promise<unknown>, done: string) => {
	const form = formFields(await event.request.formData());
	try {
		await step(form);
		return { discussed: done };
	} catch (err) {
		if (err instanceof z.ZodError) return fail(400, { discussMessage: err.issues[0].message });
		const failed = actionError(err, event.locals.requestId);
		return fail(failed.status, { discussMessage: failed.data.message });
	}
};

export const discussionActions = (type: DiscussionType, pick: (event: RequestEvent) => string) => ({
	discuss: (event: RequestEvent) =>
		run(event, (form) => postDiscussion(requireMember(event.locals), type, pick(event), form.body), 'Message posted.'),
	discussRemove: (event: RequestEvent) =>
		run(
			event,
			(form) => removeDiscussion(requireMember(event.locals), type, pick(event), form.messageId ?? ''),
			'Message removed.'
		)
});
