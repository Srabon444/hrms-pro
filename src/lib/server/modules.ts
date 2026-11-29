import { error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { MODULE_IDS, moduleOn, overridesFor, type ModuleId, type ModuleOverrides } from '../modules';
import type { Permission } from '../rbac/permissions';
import { tenantSettings } from './db/schema';
import { licensedModules } from './licence';
import { can, requireMember, userCtx } from './rbac/access';
import { withTenant, type TenantCtx, type Tx } from './tenancy';

type TenantLocals = Parameters<typeof requireMember>[0];

const licensedIn = (licensed: readonly string[] | '*') => (id: string) => licensed === '*' || licensed.includes(id);

async function stored(tx: Tx) {
	const [row] = await tx
		.select({
			tenantId: tenantSettings.tenantId,
			modulesEnabled: tenantSettings.modulesEnabled,
			modulesDisabled: tenantSettings.modulesDisabled
		})
		.from(tenantSettings);
	return row;
}

export async function moduleOverrides(tx: Tx): Promise<ModuleOverrides> {
	const row = await stored(tx);
	if (!row) return { modulesEnabled: [], modulesDisabled: [] };
	const inPlan = licensedIn(await licensedModules(row.tenantId));
	return {
		modulesEnabled: row.modulesEnabled.filter(inPlan),
		modulesDisabled: [...new Set([...row.modulesDisabled, ...MODULE_IDS.filter((id) => !inPlan(id))])]
	};
}

export async function modulesInPlan(tx: Tx): Promise<ModuleId[]> {
	const row = await stored(tx);
	const inPlan = licensedIn(row ? await licensedModules(row.tenantId) : '*');
	return MODULE_IDS.filter(inPlan);
}

export const modulesOn = async (tx: Tx): Promise<Set<ModuleId>> => {
	const s = await moduleOverrides(tx);
	return new Set(MODULE_IDS.filter((m) => moduleOn(s, m)));
};

export async function requireModule(locals: TenantLocals, module: ModuleId, permission?: Permission) {
	const m = requireMember(locals);
	const on = await withTenant(userCtx(m), async (tx) => moduleOn(await moduleOverrides(tx), module));
	if (!on) error(404, 'Not found');
	if (permission && !can(m.access, permission)) error(403, 'You do not have permission to do that.');
	return m;
}

export const modulesSchema = z.array(z.enum(MODULE_IDS)).transform((ids) => [...new Set(ids)]);

export async function saveModules(ctx: TenantCtx, raw: string[]): Promise<void> {
	const wanted = modulesSchema.parse(raw);
	await withTenant(ctx, async (tx) => {
		const row = await stored(tx);
		const inPlan = licensedIn(await licensedModules(row.tenantId));
		const kept = MODULE_IDS.filter((id) => !inPlan(id) && moduleOn(row, id));
		const overrides = overridesFor([...wanted.filter(inPlan), ...kept]);
		await tx.update(tenantSettings).set(overrides).where(eq(tenantSettings.tenantId, row.tenantId));
	});
}
