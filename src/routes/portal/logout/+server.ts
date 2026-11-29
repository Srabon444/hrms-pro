import { redirect } from '@sveltejs/kit';
import { clearStaffCookies, PORTAL_COOKIE } from '#lib/server/portal/cookies.ts';
import { signOut } from '#lib/server/portal/staff.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ cookies, url }) => {
	await signOut(cookies.get(PORTAL_COOKIE));
	clearStaffCookies(cookies, url);
	redirect(303, '/portal/login?notice=signedout');
};
