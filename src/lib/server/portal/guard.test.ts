import { globSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PORTAL_ROUTES, portalAccess } from './guard';

const staff = (roles: ('admin' | 'issuer')[]) => ({ id: 'x', email: 'x@v.test', name: 'X', roles });

describe('portal route guard', () => {
	it('lists every portal route', () => {
		const routes = globSync('src/routes/portal/**/{+page.svelte,+server.ts}').map(
			(f) => f.replace(/^src\/routes/, '').replace(/\/\+(page\.svelte|server\.ts)$/, '') || '/'
		);
		expect([...new Set(routes)].sort()).toEqual(Object.keys(PORTAL_ROUTES).sort());
	});

	it('denies unknown routes and checks sign-in and the admin role', () => {
		expect(portalAccess(null, staff(['admin']))).toBe('missing');
		expect(portalAccess('/t/[slug]', staff(['admin']))).toBe('missing');
		expect(portalAccess('/portal/login', null)).toBe('ok');
		expect(portalAccess('/portal', null)).toBe('sign_in');
		expect(portalAccess('/portal/staff', null)).toBe('sign_in');
		expect(portalAccess('/portal/staff', staff(['issuer']))).toBe('forbidden');
		expect(portalAccess('/portal/audit', staff(['admin']))).toBe('ok');
		expect(portalAccess('toString', staff(['admin']))).toBe('missing');
	});
});
