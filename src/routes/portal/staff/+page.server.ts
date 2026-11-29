import { actionError, field } from '#lib/server/http/forms.ts';
import { STAFF_ROLES, type StaffRole } from '#lib/server/portal/schema.ts';
import { createStaff, listStaff, resetStaff, setStaffDisabled } from '#lib/server/portal/staff.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async () => ({ staff: await listStaff(), roles: STAFF_ROLES });

const setupLink = (url: URL, token: string) => `${url.origin}/portal/setup/${token}`;

export const actions: Actions = {
	add: async ({ request, url, locals }) => {
		const form = await request.formData();
		try {
			const { token } = await createStaff(
				{
					email: field(form, 'email'),
					name: field(form, 'name'),
					roles: form.getAll('roles').map(String) as StaffRole[]
				},
				locals.staff!.id
			);
			return { link: setupLink(url, token), email: field(form, 'email') };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	reset: async ({ request, url, locals }) => {
		const form = await request.formData();
		try {
			const { token } = await resetStaff(field(form, 'id'), locals.staff!.id);
			return { link: setupLink(url, token), email: field(form, 'email') };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	disable: async ({ request, locals }) => {
		try {
			await setStaffDisabled(field(await request.formData(), 'id'), true, locals.staff!.id);
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	enable: async ({ request, locals }) => {
		try {
			await setStaffDisabled(field(await request.formData(), 'id'), false, locals.staff!.id);
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	}
};
