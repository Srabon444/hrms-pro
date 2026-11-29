import { portalPool } from '#lib/server/portal/db.ts';

export const GET = async () => {
	await portalPool().sql`select 1`;
	return Response.json({ status: 'ok' });
};
