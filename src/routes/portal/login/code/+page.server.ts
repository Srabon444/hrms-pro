import { redirect } from '@sveltejs/kit';
import { actionError, field } from '#lib/server/http/forms.ts';
import { PORTAL_PENDING_COOKIE, setStaffSession } from '#lib/server/portal/cookies.ts';
import { verifyCode } from '#lib/server/portal/staff.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ cookies, locals }) => {
	if (locals.staff) redirect(303, '/portal');
	if (!cookies.get(PORTAL_PENDING_COOKIE)) redirect(303, '/portal/login?notice=expired');
};

export const actions: Actions = {
	default: async ({ request, cookies, url, locals, getClientAddress }) => {
		const code = field(await request.formData(), 'code');
		try {
			setStaffSession(cookies, url, await verifyCode(cookies.get(PORTAL_PENDING_COOKIE), code, getClientAddress()));
		} catch (err) {
			return actionError(err, locals.requestId);
		}
		redirect(303, '/portal');
	}
};
