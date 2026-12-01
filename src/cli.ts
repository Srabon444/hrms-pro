import { createPrivateKey, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { hashPassword } from './lib/server/auth/password';
import { createUser, findUserByEmail } from './lib/server/auth/users';
import { authPool, closePools } from './lib/server/db';
import { migrateDatabase } from './lib/server/db/migrate';
import { tenants, users } from './lib/server/db/schema';
import { instanceIdentity } from './lib/server/instance';
import {
	assertReleaseCovered,
	entitlements,
	installLicence,
	licenceSchema,
	readLicence,
	rebindNewIdentity,
	signLicence
} from './lib/server/licence';
import { testKeysLoaded } from './lib/server/licence-test-hook';
import { activateLicence, requestLicenceMove } from './lib/server/licence-online';
import { inviteLink } from './lib/server/invitations';
import { log } from './lib/server/log';
import { DEMO_LOCALE, seedDemo } from './lib/server/demo-seed';
import { provisionTenant, seedTenant, syncSystemRoles } from './lib/server/platform/tenants';
import { closePortalPool, migratePortal } from './lib/server/portal/db';
import { auditBroken, createStaff } from './lib/server/portal/staff';
import { closeQueues } from './lib/server/queue';
import { closeRedis } from './lib/server/redis';
import { NEUTRAL_LOCALE } from './lib/server/settings';
import { ensureBucket } from './lib/server/storage';
import { systemCtx, withTenant } from './lib/server/tenancy';

try {
	process.loadEnvFile();
} catch {
	void 0;
}

async function readStdin(): Promise<string> {
	if (process.stdin.isTTY) throw new Error('pipe the password on stdin, e.g. printf %s "$PW" | npm run cli -- ...');
	let data = '';
	for await (const chunk of process.stdin) data += chunk;
	return data.replace(/\r?\n$/, '');
}

async function ensureUser(
	email: string,
	name: string,
	password: string,
	opts: { isPlatformAdmin?: boolean; resetPassword?: boolean } = {}
): Promise<string> {
	const existing = await findUserByEmail(email);
	if (!existing) return createUser({ email, name, password, isPlatformAdmin: opts.isPlatformAdmin });
	const patch = {
		...(opts.isPlatformAdmin ? { isPlatformAdmin: true } : {}),
		...(opts.resetPassword ? { passwordHash: await hashPassword(password), name } : {})
	};
	if (Object.keys(patch).length) await authPool().db.update(users).set(patch).where(eq(users.id, existing.id));
	return existing.id;
}

const flag = (args: string[], name: string) => {
	const i = args.indexOf(`--${name}`);
	if (i < 0) return undefined;
	const value = args[i + 1];
	if (!value || value.startsWith('--')) throw new Error(`--${name} needs a value`);
	return value;
};

async function install(file: string) {
	const { licence, result } = await installLicence(readFileSync(file, 'utf8'), null);
	console.error(`licence ${licence.id} v${licence.version} for ${licence.customer}: ${result}`);
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
	async migrate(args) {
		const licence = flag(args, 'licence');
		const incoming = licence ? readFileSync(licence, 'utf8') : null;
		if (incoming) readLicence(incoming);
		await assertReleaseCovered(incoming);
		await migrateDatabase();
		await ensureBucket();
		for (const t of await authPool().db.select({ id: tenants.id, slug: tenants.slug }).from(tenants)) {
			const changed = await withTenant(systemCtx(t.id), (tx) => syncSystemRoles(tx, t.id));
			if (changed.added || changed.removed) log.info({ tenant: t.slug, ...changed }, 'system roles synced');
		}
		log.info('migrations applied');
		if (licence) await install(licence);
	},

	async 'licence-info'() {
		const me = await instanceIdentity();
		process.stdout.write(
			`instance id: ${me.instanceId}\nactive organisations: ${me.tenants}\nseats in use: ${me.seats}\nrequest code: ${me.requestCode}\n`
		);
	},

	async 'licence-install'([file]) {
		if (!file) throw new Error('usage: licence-install <file>');
		await install(file);
	},

	async 'licence-activate'([code]) {
		if (!code) throw new Error('usage: licence-activate <activation code>');
		const { licence, activated } = await activateLicence(code, null);
		console.error(
			`licence ${licence.id} v${licence.version} for ${licence.customer}: ${activated ? 'activated' : 'unchanged'}`
		);
	},

	async 'licence-move'([id]) {
		if (!id) throw new Error('usage: licence-move <licence id>');
		console.error(`confirmation email sent to ${await requestLicenceMove(id)}; then run licence-activate <code>`);
	},

	async 'licence-rebind'(args) {
		const confirmId = flag(args, 'confirm');
		if (!args.includes('--new-identity') || !confirmId)
			throw new Error('usage: licence-rebind --new-identity --confirm <current instance id>');
		const { from } = await rebindNewIdentity(confirmId);
		const me = await instanceIdentity();
		process.stdout.write(
			`old instance id: ${from}\nnew instance id: ${me.instanceId}\nrequest code: ${me.requestCode}\nInstalled licences and the online lease were removed. Restart the app and the worker, then ask your vendor for a sandbox licence with this request code.\n`
		);
	},

	async 'licence-issue'(args) {
		const key = flag(args, 'key');
		const kid = flag(args, 'kid');
		const file = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
		if (!key || !kid || !file) throw new Error('usage: licence-issue --key <pem> --kid <kid> <payload.json>');
		const doc = signLicence(licenceSchema.parse(JSON.parse(readFileSync(file, 'utf8'))), [
			{ kid, key: createPrivateKey(readFileSync(key)) }
		]);
		readLicence(doc);
		process.stdout.write(`${doc}\n`);
	},

	async 'licence-check'() {
		const rows = await authPool().db.select({ id: tenants.id, slug: tenants.slug }).from(tenants);
		const all = await entitlements(rows.map((t) => t.id));
		for (const t of rows) {
			const e = all.get(t.id)!;
			process.stdout.write(`${t.slug}\t${e.state}\t${e.reasons.join(',') || '-'}\t${e.licence?.id ?? '-'}\n`);
		}
		if ([...all.values()].some((e) => e.state === 'restricted')) process.exitCode = 1;
	},

	async 'create-platform-admin'([email, ...name]) {
		if (!email) throw new Error('usage: create-platform-admin <email> [name]');
		const id = await ensureUser(email, name.join(' ') || email, await readStdin(), { isPlatformAdmin: true });
		console.error(`platform admin ready: ${email} (${id})`);
	},

	async 'create-tenant'(args) {
		const [slug, name, ownerEmail] = args.filter((a) => !a.startsWith('--'));
		if (!slug || !name || !ownerEmail)
			throw new Error(
				'usage: create-tenant <slug> <name> <owner-email> [--timezone=UTC] [--currency=USD] [--fiscal-start=1] [--weekend=0,6]'
			);
		const option = (key: string) => args.find((a) => a.startsWith(`--${key}=`))?.slice(key.length + 3);
		const locale = {
			timezone: option('timezone') ?? NEUTRAL_LOCALE.timezone,
			currency: option('currency') ?? NEUTRAL_LOCALE.currency,
			fiscalYearStartMonth: option('fiscal-start') ?? NEUTRAL_LOCALE.fiscalYearStartMonth,
			weekendDays: option('weekend')?.split(',').filter(Boolean) ?? NEUTRAL_LOCALE.weekendDays
		};
		const t = await provisionTenant({ slug, name, ownerEmail, locale }, null);
		console.error(`tenant ${t.slug} created; owner invitation: ${inviteLink(t.invitationToken)}`);
	},

	async 'portal-migrate'() {
		await migratePortal();
		log.info('portal migrations applied');
	},

	async 'portal-staff-add'(args) {
		const email = flag(args, 'email');
		const roles = flag(args, 'roles')?.split(',') ?? [];
		if (!email || !roles.length || !process.env.PORTAL_URL)
			throw new Error(
				'usage: PORTAL_URL=https://portal.example.com portal-staff-add --email <email> --roles admin[,issuer,approver] [--name <name>]'
			);
		const { token } = await createStaff({ email, name: flag(args, 'name') ?? email, roles: roles as never }, null);
		process.stdout.write(`${process.env.PORTAL_URL}/portal/setup/${token}\n`);
	},

	async 'portal-audit-verify'() {
		const broken = await auditBroken();
		if (broken === null) return void process.stdout.write('audit chain intact\n');
		process.stdout.write(`audit chain broken at entry ${broken}\n`);
		process.exitCode = 1;
	},

	async seed() {
		if (process.env.NODE_ENV === 'production') throw new Error('seed refuses to run with NODE_ENV=production');
		if (!testKeysLoaded()) throw new Error('seed needs the test licence keys: run it with npm run db:seed');
		process.env.TEST_MODE = '1';
		const password = process.env.SEED_PASSWORD || randomBytes(12).toString('base64url');
		await ensureUser('admin@hrms.local', 'Platform Admin', password, { isPlatformAdmin: true, resetPassword: true });
		const name = 'Nimbus Labs Ltd';
		let [tenant] = await authPool().db.select().from(tenants).where(eq(tenants.slug, 'demo'));
		if (!tenant) [tenant] = await authPool().db.insert(tenants).values({ slug: 'demo', name }).returning();
		await authPool().db.update(tenants).set({ name }).where(eq(tenants.id, tenant.id));
		await withTenant(systemCtx(tenant.id), (tx) => seedTenant(tx, tenant.id, DEMO_LOCALE));
		await seedDemo({ id: tenant.id, slug: tenant.slug, name }, password, ensureUser);
		await (await import('../tests/licence')).installTestLicence();
		console.error(
			`seeded tenant /t/demo (${name}); users admin@hrms.local, owner@demo.local, hr@demo.local, finance@demo.local, payroll@demo.local, manager@demo.local, staff@demo.local; password: ${process.env.SEED_PASSWORD ? '(SEED_PASSWORD)' : password}`
		);
	}
};

const [name, ...args] = process.argv.slice(2);
const command = name ? commands[name] : undefined;

if (!command) {
	console.error(`usage: cli <${Object.keys(commands).join('|')}>`);
	process.exit(2);
}

try {
	await command(args);
} catch (err) {
	log.error({ err }, `${name} failed`);
	process.exitCode = 1;
} finally {
	await Promise.all([closePools(), closeRedis(), closeQueues(), closePortalPool()]);
}
