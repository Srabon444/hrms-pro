import type { Cookies } from '@sveltejs/kit';

export const PORTAL_COOKIE = 'hrms_portal';
export const PORTAL_PENDING_COOKIE = 'hrms_portal_pending';

const base = (url: URL) => ({
	path: '/portal',
	httpOnly: true,
	sameSite: 'strict' as const,
	secure: url.protocol === 'https:'
});

export function setStaffSession(cookies: Cookies, url: URL, s: { token: string; expiresAt: Date }) {
	cookies.set(PORTAL_COOKIE, s.token, { ...base(url), expires: s.expiresAt });
	cookies.delete(PORTAL_PENDING_COOKIE, base(url));
}

export const setPending = (cookies: Cookies, url: URL, s: { token: string; expiresAt: Date }) =>
	cookies.set(PORTAL_PENDING_COOKIE, s.token, { ...base(url), expires: s.expiresAt });

export function clearStaffCookies(cookies: Cookies, url: URL) {
	cookies.delete(PORTAL_COOKIE, base(url));
	cookies.delete(PORTAL_PENDING_COOKIE, base(url));
}
