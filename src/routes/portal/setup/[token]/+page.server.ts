import { fail } from '@sveltejs/kit';
import { actionError, field } from '#lib/server/http/forms.ts';
import { setStaffSession } from '#lib/server/portal/cookies.ts';
import { completeSetup, setupView } from '#lib/server/portal/staff.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => ({ setup: await setupView(params.token) });

export const actions: Actions = {
	default: async ({ request, params, cookies, url, locals }) => {
		const form = await request.formData();
		const password = field(form, 'password');
		if (password !== field(form, 'confirm')) return fail(400, { message: 'The two passwords do not match.' });
		try {
			const done = await completeSetup(params.token, password, field(form, 'code'));
			setStaffSession(cookies, url, done);
			return { recoveryCodes: done.recoveryCodes };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	}
};
