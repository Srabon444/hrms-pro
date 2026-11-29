import { error, redirect } from '@sveltejs/kit';
import { CHAT_LIVE } from '#lib/chat-live.ts';
import {
	addMembers,
	channelPage,
	editMessage,
	joinChannel,
	leaveChannel,
	reactMessage,
	removeMessage,
	reportMessage,
	sendMessage,
	setMuted
} from '#lib/server/chat.ts';
import { pickFiles } from '#lib/server/http/attachments.ts';
import { employeeActionError as failed, formFields } from '#lib/server/http/employee-form.ts';
import { actionError } from '#lib/server/http/forms.ts';
import { requireModule } from '#lib/server/modules.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url, depends }) => {
	depends(CHAT_LIVE);
	const m = await requireModule(locals, 'chat');
	try {
		return await channelPage(m, params.channelId, {
			before: url.searchParams.get('before'),
			thread: url.searchParams.get('thread')
		});
	} catch (err) {
		const f = actionError(err, locals.requestId);
		error(f.status, f.data.message);
	}
};

type Member = Awaited<ReturnType<typeof requireModule>>;
const act =
	(step: (m: Member, id: string, data: FormData) => Promise<unknown>, done: string): Actions[string] =>
	async ({ request, locals, params }) => {
		const m = await requireModule(locals, 'chat');
		const data = await request.formData();
		const form = formFields(data);
		try {
			await step(m, params.channelId, data);
		} catch (err) {
			return failed(err, locals.requestId, form);
		}
		return { done };
	};

export const actions: Actions = {
	send: act(
		(m, id, data) =>
			sendMessage(
				m,
				id,
				{
					body: String(data.get('body') ?? ''),
					mentions: data.getAll('mentions').map(String),
					parent: String(data.get('parent') ?? '')
				},
				pickFiles(data)
			),
		'Sent.'
	),
	edit: act(
		(m, id, data) =>
			editMessage(m, id, { messageId: String(data.get('messageId') ?? ''), body: String(data.get('body') ?? '') }),
		'Saved.'
	),
	remove: act((m, id, data) => removeMessage(m, id, String(data.get('messageId') ?? '')), 'Message removed.'),
	react: act(
		(m, id, data) =>
			reactMessage(m, id, { messageId: String(data.get('messageId') ?? ''), emoji: String(data.get('emoji') ?? '') }),
		'Saved.'
	),
	join: act((m, id) => joinChannel(m, id), 'You joined the channel.'),
	add: act((m, id, data) => addMembers(m, id, { members: data.getAll('members').map(String) }), 'People added.'),
	mute: act((m, id, data) => setMuted(m, id, data.get('muted') === 'on'), 'Saved.'),
	report: act((m, id, data) => reportMessage(m, id, String(data.get('messageId') ?? '')), 'Reported to HR.'),
	leave: async ({ locals, params }) => {
		const m = await requireModule(locals, 'chat');
		try {
			await leaveChannel(m, params.channelId);
		} catch (err) {
			return failed(err, locals.requestId, {});
		}
		redirect(303, `/t/${m.tenant.slug}/chat`);
	}
};
