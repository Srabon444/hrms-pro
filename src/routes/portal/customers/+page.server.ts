import { actionError, field } from '#lib/server/http/forms.ts';
import { createCustomer, listCustomers, setCustomerContact } from '#lib/server/portal/licences.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async () => ({ customers: await listCustomers() });

export const actions: Actions = {
	add: async ({ request, locals }) => {
		const form = await request.formData();
		try {
			await createCustomer({ name: field(form, 'name'), contact: field(form, 'contact') }, locals.staff!);
			return { added: field(form, 'name') };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	contact: async ({ request, locals }) => {
		const form = await request.formData();
		try {
			await setCustomerContact(field(form, 'id'), field(form, 'contact'), locals.staff!);
			return { contactSaved: true };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	}
};
