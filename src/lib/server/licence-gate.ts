import { redirect, type RequestEvent } from '@sveltejs/kit';
import { AppError } from './errors';
import { entitlement, LICENCE_BLOCKED } from './licence';

export const RESTRICTED_WRITES: Record<string, readonly string[]> = {
	'/t/[slug]/settings/licence': ['install', 'activate'],
	'/t/[slug]/notifications': ['read', 'readAll', 'prefs'],
	'/t/[slug]/chat/[channelId]': ['leave'],
	'/t/[slug]/attendance': ['punch'],
	'/t/[slug]/employees/[employeeId]': ['recordExit'],
	'/t/[slug]/settings/users': ['revoke'],
	'/t/[slug]/settings/users/[membershipId]': ['status'],
	'/t/[slug]/settings/api-keys': ['reauth', 'revoke'],
	'/t/[slug]/settings/attendance-devices': ['reauth', 'revoke'],
	'/t/[slug]/settings/kiosks': ['revoke'],
	'/t/[slug]/settings/sso': ['reauth', 'scimRevoke'],
	'/t/[slug]/settings/webhooks': ['reauth', 'remove'],
	'/t/[slug]/calendar': ['revokeFeed'],
	'/t/[slug]/chat/exports': ['request'],
	'/t/[slug]/payslips': ['setPdfPassword', 'removePdfPassword']
};

export const actionOf = (url: URL): string =>
	[...url.searchParams.keys()].find((k) => k.startsWith('/'))?.slice(1) ?? 'default';

export async function licenceBlocks(tenantId: string, routeId: string | null, url: URL): Promise<boolean> {
	if (routeId && RESTRICTED_WRITES[routeId]?.includes(actionOf(url))) return false;
	const e = await entitlement(tenantId).catch((err) => (err instanceof AppError ? null : Promise.reject(err)));
	return !e || e.state === 'restricted';
}

export function licenceRefusal(event: Pick<RequestEvent, 'request' | 'url'>): Response {
	const json = (body: unknown) =>
		new Response(JSON.stringify(body), { status: 402, headers: { 'content-type': 'application/json' } });
	if (event.request.headers.get('x-sveltekit-action') === 'true')
		return json({ type: 'failure', status: 402, data: JSON.stringify([{ message: 1 }, LICENCE_BLOCKED]) });
	if (!event.request.headers.get('accept')?.includes('text/html')) return json({ message: LICENCE_BLOCKED });
	redirect(303, `${event.url.pathname}?licence=refused`);
}

export const licenceRefused = (url: URL): string | null =>
	url.searchParams.get('licence') === 'refused' ? LICENCE_BLOCKED : null;
