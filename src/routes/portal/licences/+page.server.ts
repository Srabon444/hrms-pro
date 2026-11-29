import { listLicences, pendingApprovals } from '#lib/server/portal/licences.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => ({
	licences: await listLicences(),
	pending: locals.staff!.roles.includes('approver') ? await pendingApprovals(locals.staff!) : []
});
