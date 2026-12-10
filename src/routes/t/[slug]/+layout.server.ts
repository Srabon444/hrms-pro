import { and, count, eq, isNull } from 'drizzle-orm';
import { allowedSettingsPages, NAV } from '#lib/nav.ts';
import { aiFeaturesOn } from '#lib/server/ai/settings.ts';
import { employees, notifications } from '#lib/server/db/schema/index.ts';
import { AppError } from '#lib/server/errors.ts';
import { licenceRefused } from '#lib/server/licence-gate.ts';
import { entitlement, licenceNotice, pathsOpen } from '#lib/server/licence.ts';
import { can, requireMember, userCtx } from '#lib/server/rbac/access.ts';
import { modulesOn } from '#lib/server/modules.ts';
import { tenantCurrency } from '#lib/server/settings.ts';
import { withTenant } from '#lib/server/tenancy/index.ts';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals, url }) => {
	const m = requireMember(locals);
	const { unread, currency, modules, ai, employeeName } = await withTenant(userCtx(m), async (tx) => ({
		unread: (
			await tx
				.select({ unread: count() })
				.from(notifications)
				.where(and(eq(notifications.membershipId, m.access.membershipId), isNull(notifications.readAt)))
		)[0].unread,
		currency: await tenantCurrency(tx),
		modules: await modulesOn(tx),
		ai: await aiFeaturesOn(tx, m),
		employeeName: m.access.employeeId
			? (await tx.select({ name: employees.fullName }).from(employees).where(eq(employees.id, m.access.employeeId)))[0]
					?.name
			: undefined
	}));
	const open = await pathsOpen(m.tenant.id, true);
	const licence = await entitlement(m.tenant.id).then(
		(e) => ({ notice: licenceNotice(e), sandbox: e.licence?.kind === 'sandbox' }),
		(err) => (err instanceof AppError ? { notice: err.message, sandbox: false } : Promise.reject(err))
	);
	return {
		licence: {
			notice: can(m.access, 'settings.manage') ? licence.notice : null,
			sandbox: licence.sandbox,
			refused: licenceRefused(url)
		},
		tenant: { id: m.tenant.id, slug: m.tenant.slug, name: m.tenant.name },
		membership: { status: locals.membership!.status },
		user: { id: m.user.userId, name: employeeName ?? m.user.name, email: m.user.email },
		nav: NAV.filter(
			(item) =>
				open(item.href) &&
				(!item.self || m.access.employeeId) &&
				(!item.active || locals.membership!.status === 'active') &&
				(!item.module || modules.has(item.module)) &&
				(!item.ai || ai[item.ai]) &&
				(!item.perm || [item.perm].flat().some((p) => can(m.access, p)))
		).map(({ href, label, group }) => ({ href, label, group })),
		settingsMenu: allowedSettingsPages((perm) => can(m.access, perm), modules, open).map(({ href, label, group }) => ({
			href,
			label,
			group
		})),
		unread,
		currency,
		ai
	};
};
