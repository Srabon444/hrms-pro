import { error } from '@sveltejs/kit';
import { AppError } from '#lib/server/errors.ts';
import { downloadLicence } from '#lib/server/portal/licences.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals }) => {
	const version = Number(params.version);
	try {
		const document = await downloadLicence(params.id, version, locals.staff!);
		return new Response(`${document}\n`, {
			headers: {
				'content-type': 'text/plain; charset=utf-8',
				'content-disposition': `attachment; filename="licence-${params.id}-v${version}.hrmsl"`,
				'cache-control': 'no-store'
			}
		});
	} catch (err) {
		if (err instanceof AppError) error(err.status, err.message);
		throw err;
	}
};
