import { redirect } from '@sveltejs/kit';
import { actionError, field } from '#lib/server/http/forms.ts';
import {
	defaultTerms,
	issueLicence,
	licenceChoices,
	listCustomers,
	termsFromForm
} from '#lib/server/portal/licences.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url }) => ({
	customers: await listCustomers(),
	customerId: url.searchParams.get('customer') ?? '',
	terms: defaultTerms(),
	choices: licenceChoices()
});

export const actions: Actions = {
	default: async ({ request, locals }) => {
		const form = await request.formData();
		let done;
		try {
			done = await issueLicence(
				{
					customerId: field(form, 'customerId'),
					requestCode: field(form, 'requestCode'),
					scope: field(form, 'scope') as 'instance',
					tenantId: field(form, 'tenantId'),
					terms: termsFromForm(form)
				},
				locals.staff!
			);
		} catch (err) {
			return actionError(err, locals.requestId);
		}
		redirect(303, `/portal/licences/${done.licenceId}?${done.status}`);
	}
};
