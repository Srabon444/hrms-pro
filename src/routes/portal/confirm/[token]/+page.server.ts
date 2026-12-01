import { actionError } from '#lib/server/http/forms.ts';
import { confirm, confirmationView } from '#lib/server/portal/confirmations.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => ({ confirmation: await confirmationView(params.token) });

export const actions: Actions = {
	default: async ({ params, getClientAddress, locals }) => {
		try {
			return { confirmed: await confirm(params.token, getClientAddress()) };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	}
};
