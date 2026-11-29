import { auditBroken, listAudit } from '#lib/server/portal/staff.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async () => ({ rows: await listAudit() });

export const actions: Actions = {
	verify: async () => ({ broken: await auditBroken() })
};
