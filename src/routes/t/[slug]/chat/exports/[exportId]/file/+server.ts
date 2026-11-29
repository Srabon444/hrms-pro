import { error } from '@sveltejs/kit';
import { exportFile } from '#lib/server/chat-compliance.ts';
import { toCsv } from '#lib/server/csv.ts';
import { actionError } from '#lib/server/http/forms.ts';
import { requireModule } from '#lib/server/modules.ts';
import { downloadLimit } from '#lib/server/ratelimit.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params }) => {
	const m = await requireModule(locals, 'chat', 'chat.export');
	const limited = await downloadLimit(m.user.userId);
	if (limited) return limited;
	try {
		const { fileName, rows } = await exportFile(m, params.exportId);
		return new Response(toCsv(rows), {
			headers: {
				'content-type': 'text/csv; charset=utf-8',
				'content-disposition': `attachment; filename="${fileName}"`,
				'x-content-type-options': 'nosniff',
				'cache-control': 'private, no-store'
			}
		});
	} catch (err) {
		const f = actionError(err, locals.requestId);
		error(f.status, f.data.message);
	}
};
