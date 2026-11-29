import { error } from '@sveltejs/kit';
import { reportQueue, resolveReport } from '#lib/server/chat-compliance.ts';
import { employeeActionError as failed, formFields } from '#lib/server/http/employee-form.ts';
import { actionError } from '#lib/server/http/forms.ts';
import { requireModule } from '#lib/server/modules.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	const m = await requireModule(locals, 'chat', 'chat.moderate');
	try {
		return await reportQueue(m);
	} catch (err) {
		const f = actionError(err, locals.requestId);
		error(f.status, f.data.message);
	}
};

export const actions: Actions = {
	resolve: async ({ request, locals }) => {
		const m = await requireModule(locals, 'chat', 'chat.moderate');
		const form = formFields(await request.formData());
		try {
			await resolveReport(m, form);
		} catch (err) {
			return failed(err, locals.requestId, form);
		}
		return { done: form.outcome === 'removed' ? 'Message removed.' : 'Report dismissed.' };
	}
};
