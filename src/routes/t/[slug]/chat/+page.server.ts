import { redirect } from '@sveltejs/kit';
import { CHAT_LIVE } from '#lib/chat-live.ts';
import { chatHome, createChannel, openDirect } from '#lib/server/chat.ts';
import { employeeActionError as failed, formFields } from '#lib/server/http/employee-form.ts';
import { requireModule } from '#lib/server/modules.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url, depends }) => {
	depends(CHAT_LIVE);
	const m = await requireModule(locals, 'chat');
	return chatHome(m, url.searchParams.get('tab'));
};

export const actions: Actions = {
	direct: async ({ request, locals }) => {
		const m = await requireModule(locals, 'chat');
		const form = formFields(await request.formData());
		let id: string;
		try {
			id = await openDirect(m, form);
		} catch (err) {
			return failed(err, locals.requestId, form);
		}
		redirect(303, `/t/${m.tenant.slug}/chat/${id}`);
	},
	channel: async ({ request, locals }) => {
		const m = await requireModule(locals, 'chat');
		const data = await request.formData();
		const form = formFields(data);
		let id: string;
		try {
			id = await createChannel(m, { ...form, members: data.getAll('members').map(String) });
		} catch (err) {
			return failed(err, locals.requestId, form);
		}
		redirect(303, `/t/${m.tenant.slug}/chat/${id}`);
	}
};
