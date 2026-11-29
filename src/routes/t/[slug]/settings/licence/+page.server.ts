import { error } from '@sveltejs/kit';
import { authPool } from '#lib/server/db/index.ts';
import { AppError } from '#lib/server/errors.ts';
import { actionError } from '#lib/server/http/forms.ts';
import { instanceIdentity, type Usage } from '#lib/server/instance.ts';
import { entitlement, installLicence, licenceFromForm, licenceNotice, licenceSummary } from '#lib/server/licence.ts';
import { requirePerm } from '#lib/server/rbac/access.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	const m = requirePerm(locals, 'settings.manage');
	const e = await entitlement(m.tenant.id);
	const canInstall = m.access.isOwner && !e.host;
	const [[usage], request] = await Promise.all([
		authPool().sql<Usage[]>`select tenants, seats from licence_usage(${e.host ? m.tenant.id : null})`,
		canInstall
			? instanceIdentity().then(
					(i) => i.requestCode,
					(err) => (err instanceof AppError ? null : Promise.reject(err))
				)
			: null
	]);
	return {
		state: e.state,
		notice: licenceNotice(e),
		licence: licenceSummary(e),
		seats: usage.seats,
		canInstall,
		requestCode: request
	};
};

export const actions: Actions = {
	default: async ({ request, locals }) => {
		const m = requirePerm(locals, 'settings.manage');
		if (!m.access.isOwner) error(403, 'Only the owner can install a licence.');
		try {
			if ((await entitlement(m.tenant.id)).host)
				throw new AppError('forbidden', 'The platform admin installs licences on this server.', 403);
			const { licence, result } = await installLicence(await licenceFromForm(await request.formData()), m.user.userId, {
				scope: 'instance'
			});
			return {
				done:
					result === 'unchanged'
						? 'That licence is already installed.'
						: `Licence for ${licence.customer} (version ${licence.version}) installed.`
			};
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	}
};
