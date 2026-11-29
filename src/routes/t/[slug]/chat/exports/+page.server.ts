import { error } from '@sveltejs/kit';
import { decideExport, exportsPage, requestExport } from '#lib/server/chat-compliance.ts';
import { employeeActionError as failed, formFields } from '#lib/server/http/employee-form.ts';
import { actionError } from '#lib/server/http/forms.ts';
import { requireModule } from '#lib/server/modules.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	const m = await requireModule(locals, 'chat', 'chat.export');
	try {
		return await exportsPage(m);
	} catch (err) {
		const f = actionError(err, locals.requestId);
		error(f.status, f.data.message);
	}
};

const decide =
	(approve: boolean): Actions[string] =>
	async ({ request, locals }) => {
		const m = await requireModule(locals, 'chat', 'chat.export');
		const form = formFields(await request.formData());
		try {
			await decideExport(m, form.id ?? '', approve);
		} catch (err) {
			return failed(err, locals.requestId, form);
		}
		return { done: approve ? 'Export approved.' : 'Export rejected.' };
	};

export const actions: Actions = {
	request: async ({ request, locals }) => {
		const m = await requireModule(locals, 'chat', 'chat.export');
		const data = await request.formData();
		const form = formFields(data);
		try {
			await requestExport(m, { ...form, people: data.getAll('people').map(String) });
		} catch (err) {
			return failed(err, locals.requestId, form);
		}
		return { done: 'Export requested. Someone else with export access must approve it.' };
	},
	approve: decide(true),
	reject: decide(false)
};
