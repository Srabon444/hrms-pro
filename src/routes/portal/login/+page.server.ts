import { fail, redirect } from '@sveltejs/kit';
import { AppError } from '#lib/server/errors.ts';
import { actionError, field } from '#lib/server/http/forms.ts';
import { setPending } from '#lib/server/portal/cookies.ts';
import { signIn } from '#lib/server/portal/staff.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, url }) => {
	if (locals.staff) redirect(303, '/portal');
	return { notice: url.searchParams.get('notice') };
};

export const actions: Actions = {
	default: async ({ request, cookies, url, locals, getClientAddress }) => {
		const form = await request.formData();
		const email = field(form, 'email');
		try {
			setPending(cookies, url, await signIn(email, field(form, 'password'), getClientAddress()));
		} catch (err) {
			if (err instanceof AppError) return fail(err.status, { message: err.message, email });
			return actionError(err, locals.requestId);
		}
		redirect(303, '/portal/login/code');
	}
};
