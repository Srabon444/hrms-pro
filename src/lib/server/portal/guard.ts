import type { Staff } from './staff';

export const PORTAL_ROUTES = {
	'/portal': 'staff',
	'/portal/login': 'open',
	'/portal/login/code': 'open',
	'/portal/setup/[token]': 'open',
	'/portal/confirm/[token]': 'open',
	'/portal/logout': 'open',
	'/portal/healthz': 'open',
	'/portal/staff': 'admin',
	'/portal/audit': 'admin',
	'/portal/customers': 'staff',
	'/portal/licences': 'staff',
	'/portal/licences/new': 'staff',
	'/portal/licences/[id]': 'staff',
	'/portal/licences/[id]/v/[version]': 'staff',
	'/portal/api/v1/activate': 'open',
	'/portal/api/v1/heartbeat': 'open',
	'/portal/api/v1/move': 'open'
} as const satisfies Record<string, 'open' | 'staff' | 'admin'>;

export type PortalAccess = 'missing' | 'sign_in' | 'forbidden' | 'ok';

export function portalAccess(routeId: string | null, staff: Staff | null): PortalAccess {
	const need =
		routeId && Object.hasOwn(PORTAL_ROUTES, routeId) ? PORTAL_ROUTES[routeId as keyof typeof PORTAL_ROUTES] : null;
	if (!need) return 'missing';
	if (need === 'open') return 'ok';
	if (!staff) return 'sign_in';
	return need === 'admin' && !staff.roles.includes('admin') ? 'forbidden' : 'ok';
}
