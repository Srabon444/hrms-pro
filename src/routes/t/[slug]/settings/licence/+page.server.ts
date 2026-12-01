import { error } from '@sveltejs/kit';
import { authPool } from '#lib/server/db/index.ts';
import { AppError } from '#lib/server/errors.ts';
import { actionError } from '#lib/server/http/forms.ts';
import { instanceIdentity, type Usage } from '#lib/server/instance.ts';
import { entitlement, installLicence, licenceFromForm, licenceNotice, licenceSummary } from '#lib/server/licence.ts';
import { activateLicence, leaseSummary, requestLicenceMove } from '#lib/server/licence-online.ts';
import { requirePerm } from '#lib/server/rbac/access.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	const m = requirePerm(locals, 'settings.manage');
	const e = await entitlement(m.tenant.id);
	const canInstall = m.access.isOwner && !e.host;
	const [[usage], request, lease] = await Promise.all([
		authPool().sql<Usage[]>`select tenants, seats from licence_usage(${e.host ? m.tenant.id : null})`,
		canInstall
			? instanceIdentity().then(
					(i) => i.requestCode,
					(err) => (err instanceof AppError ? null : Promise.reject(err))
				)
			: null,
		e.licence?.mode === 'online' ? leaseSummary(e.licence.id) : null
	]);
	return {
		state: e.state,
		notice: licenceNotice(e),
		licence: licenceSummary(e),
		lease,
		seats: usage.seats,
		canInstall,
		requestCode: request
	};
};

async function notHost(tenantId: string) {
	if ((await entitlement(tenantId)).host)
		throw new AppError('forbidden', 'The platform admin installs licences on this server.', 403);
}

export const actions: Actions = {
	install: async ({ request, locals }) => {
		const m = requirePerm(locals, 'settings.manage');
		if (!m.access.isOwner) error(403, 'Only the owner can install a licence.');
		try {
			await notHost(m.tenant.id);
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
	},
	activate: async ({ request, locals }) => {
		const m = requirePerm(locals, 'settings.manage');
		if (!m.access.isOwner) error(403, 'Only the owner can activate a licence.');
		try {
			await notHost(m.tenant.id);
			const code = (await request.formData()).get('code');
			const { licence, activated } = await activateLicence(typeof code === 'string' ? code : '', m.user.userId, {
				scope: 'instance'
			});
			return {
				done: activated
					? `Licence for ${licence.customer} (version ${licence.version}) activated.`
					: 'This licence is already activated.'
			};
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	move: async ({ request, locals }) => {
		const m = requirePerm(locals, 'settings.manage');
		if (!m.access.isOwner) error(403, 'Only the owner can move a licence.');
		try {
			await notHost(m.tenant.id);
			const id = (await request.formData()).get('licence');
			const to = await requestLicenceMove(typeof id === 'string' ? id : '');
			return { done: `Confirmation email sent to ${to}. Enter the activation code it leads to above.` };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	}
};
