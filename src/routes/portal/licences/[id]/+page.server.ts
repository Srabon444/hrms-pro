import { actionError, field } from '#lib/server/http/forms.ts';
import {
	approveVersion,
	licenceChoices,
	licenceDetail,
	rejectVersion,
	reviseLicence,
	revokeLicence,
	termsFromForm,
	termsOfLicence
} from '#lib/server/portal/licences.ts';
import { AppError } from '#lib/server/errors.ts';
import { createActivationCode, listActivations } from '#lib/server/portal/activations.ts';
import { sendConfirmation } from '#lib/server/portal/confirmations.ts';
import { error } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
	try {
		const [licence, activations] = await Promise.all([licenceDetail(params.id), listActivations(params.id)]);
		const current = licence.versions.find((v) => v.status !== 'rejected');
		const online = licence.versions.find((v) => v.status === 'signed')?.payload.mode === 'online';
		return {
			licence,
			terms: current ? termsOfLicence(current.payload) : null,
			choices: licenceChoices(),
			online,
			activations
		};
	} catch (err) {
		if (err instanceof AppError && err.status === 404) error(404, err.message);
		throw err;
	}
};

const version = (form: FormData) => Number(field(form, 'version'));

export const actions: Actions = {
	approve: async ({ request, params, locals }) => {
		try {
			await approveVersion(params.id, version(await request.formData()), locals.staff!);
			return { done: 'Approved and signed.' };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	reject: async ({ request, params, locals }) => {
		try {
			await rejectVersion(params.id, version(await request.formData()), locals.staff!);
			return { done: 'Rejected.' };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	revoke: async ({ params, locals }) => {
		try {
			await revokeLicence(params.id, locals.staff!);
			return { done: 'Licence revoked.' };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	confirmation: async ({ request, params, locals }) => {
		const form = await request.formData();
		try {
			const kind = field(form, 'kind') === 'restore' ? 'restore' : 'address';
			const to = await sendConfirmation(params.id, field(form, 'activation'), kind, locals.staff!);
			return { done: `Confirmation email sent to ${to}.` };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	activationCode: async ({ params, locals }) => {
		try {
			return { code: await createActivationCode(params.id, locals.staff!) };
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	},
	revise: async ({ request, params, locals }) => {
		const form = await request.formData();
		try {
			const r = await reviseLicence(
				params.id,
				{ requestCode: field(form, 'requestCode'), terms: termsFromForm(form) },
				locals.staff!
			);
			return {
				done: r.status === 'signed' ? `Version ${r.version} signed.` : `Version ${r.version} waits for approval.`
			};
		} catch (err) {
			return actionError(err, locals.requestId);
		}
	}
};
