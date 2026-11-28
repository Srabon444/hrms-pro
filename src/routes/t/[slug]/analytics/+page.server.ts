import { attritionPage, canSeeAttrition } from '#lib/server/analytics.ts';
import { requireModule } from '#lib/server/modules.ts';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const m = await requireModule(locals, 'analytics', 'analytics.read');
	if (!canSeeAttrition(m.access))
		error(403, 'Retention risk needs analytics, salary and performance access for everyone.');
	return attritionPage(m, { people: url.searchParams.get('people'), department: url.searchParams.get('department') });
};
