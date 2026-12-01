import { sign, verify, type KeyObject } from 'node:crypto';
import { and, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Permission } from '../rbac/permissions';
import { SUITES, suiteAllows, suiteOfPath } from '../rbac/suites';
import { RELEASED_ON } from '../version';
import { authPool, ownerPool } from './db';
import { pgCode } from './db/errors';
import { instance, licenceLeases, licenceRevokedKids, licences, platformAudit, tenants } from './db/schema';
import { AppError } from './errors';
import { instanceKey, newIdentity } from './instance';
import { licenceKeys, type KeyClass } from './licence-keys';
import { LOCK } from './locks';
import type { Tx } from './tenancy';

export const LICENCE_PREFIX = 'HRMSL1';
export const LICENCE_MAX_BYTES = 16 * 1024;
export const FEATURES = ['api', 'sso', 'scim', 'webhooks', 'ai_platform'] as const;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const CLOCK_TOLERANCE = 72 * HOUR;
const MAX_CACHED = 10_000;

const when = z.iso.datetime({ offset: true });
const ids = z.union([z.literal('*'), z.array(z.string().min(1).max(64)).max(500)]);

export const licenceSchema = z
	.strictObject({
		v: z.literal(1),
		id: z.uuid(),
		version: z.int().min(1).max(1_000_000),
		customer: z.string().min(1).max(200),
		plan: z.string().max(100),
		kind: z.enum(['trial', 'subscription', 'perpetual', 'sandbox']),
		mode: z.enum(['online', 'offline']),
		scope: z.enum(['instance', 'tenant']),
		instance_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
		tenant_id: z.uuid().optional(),
		issued_at: when,
		starts_at: when,
		expires_at: when.nullable(),
		updates_until: z.iso.date().nullable(),
		seats: z.int().min(0).max(100_000_000),
		modules: ids,
		suites: ids,
		features: z.array(z.enum(FEATURES)).max(FEATURES.length),
		max_tenants: z.int().min(1).max(1_000_000).optional(),
		host: z.boolean().optional(),
		grace_days: z.int().min(0).max(90),
		lease_days: z.int().min(1).max(365),
		clock_reset_at: when.optional()
	})
	.superRefine((l, ctx) => {
		const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
		if ((l.scope === 'tenant') !== !!l.tenant_id) issue('tenant_id is required for, and only for, tenant licences');
		if (l.scope === 'instance' && (l.max_tenants === undefined || l.host === undefined))
			issue('instance licences need max_tenants and host');
		if (l.scope === 'tenant' && (l.max_tenants !== undefined || l.host !== undefined))
			issue('tenant licences cannot set max_tenants or host');
		if ((l.kind === 'perpetual') !== !!l.updates_until) issue('updates_until is required for, and only for, perpetual');
		if (l.clock_reset_at && l.scope !== 'instance') issue('clock_reset_at is only for instance licences');
		if (l.clock_reset_at && Date.parse(l.clock_reset_at) > Date.parse(l.issued_at))
			issue('clock_reset_at cannot be later than issued_at');
		if (l.expires_at === null && !(l.kind === 'perpetual' && l.mode === 'online'))
			issue('only online perpetual licences may have no expiry');
		if (l.expires_at && Date.parse(l.expires_at) <= Date.parse(l.starts_at))
			issue('expires_at must be after starts_at');
		if (l.mode === 'offline' && l.expires_at && Date.parse(l.expires_at) - Date.parse(l.issued_at) > 366 * DAY)
			issue('offline licences last at most 12 months');
	});

export type Licence = z.infer<typeof licenceSchema>;

export const LEASE_PREFIX = 'HRMSE1';
export const LEASE_STATUSES = ['active', 'revoked', 'clone_suspected', 'rebind_required'] as const;
const LEASE_MAX_BYTES = 3 * LICENCE_MAX_BYTES;

export const leaseSchema = z
	.strictObject({
		v: z.literal(1),
		licence_id: z.uuid(),
		licence_version: z.int().min(1).max(1_000_000),
		instance_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
		seq: z.int().min(1).max(1_000_000_000),
		issued_at: when,
		expires_at: when,
		status: z.enum(LEASE_STATUSES),
		grace_until: when.optional(),
		revoked_kids: z.array(z.string().regex(/^[a-z0-9]{1,16}$/)).max(16),
		latest: z.string().max(LICENCE_MAX_BYTES).optional()
	})
	.superRefine((l, ctx) => {
		const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
		if ((l.status === 'rebind_required') !== !!l.grace_until)
			issue('grace_until is required for, and only for, rebind_required');
		if (Date.parse(l.expires_at) <= Date.parse(l.issued_at)) issue('expires_at must be after issued_at');
	});

export type Lease = z.infer<typeof leaseSchema>;
export type LicenceState = 'active' | 'grace' | 'restricted';
export type Entitlement = {
	state: LicenceState;
	reasons: string[];
	licence: Licence | null;
	cause: Licence | null;
	graceUntil: Date | null;
	host: boolean;
	lapsedSuites: string[];
	floor?: Date;
};

export const invalid = (message: string) => new AppError('invalid_licence', message, 400);

type Signer = { kid: string; key: KeyObject };

function signDocument(prefix: string, json: unknown, signers: Signer[]): string {
	const body = Buffer.from(JSON.stringify(json)).toString('base64url');
	const message = Buffer.from(`${prefix}.${body}`);
	return [prefix, body, ...signers.map((s) => `${s.kid}:${sign(null, message, s.key).toString('base64url')}`)].join(
		'.'
	);
}

export const signLicence = (payload: Licence, signers: Signer[]): string =>
	signDocument(LICENCE_PREFIX, licenceSchema.parse(payload), signers);

export const signLease = (payload: Lease, signers: Signer[]): string =>
	signDocument(LEASE_PREFIX, leaseSchema.parse(payload), signers);

let ring: ReturnType<typeof licenceKeys> | undefined;
const parsedDocs = new Map<string, Licence>();
let revokedKids = new Set<string>();

export async function syncRevokedKids() {
	const rows = await authPool().db.select({ kid: licenceRevokedKids.kid }).from(licenceRevokedKids);
	if (rows.length === revokedKids.size) return;
	revokedKids = new Set(rows.map((r) => r.kid));
	parsedDocs.clear();
}

export const signingKids = (doc: string) =>
	doc
		.trim()
		.split('.')
		.slice(2)
		.map((p) => p.split(':')[0]);

const SIG = /^([a-z0-9]{1,16}):([A-Za-z0-9_-]{86})$/;

function openDocument(prefix: string, doc: string, keyClass: KeyClass, kind: string): unknown {
	const parts = doc.split('.');
	if (parts[0] !== prefix || parts.length < 3 || parts.length > 4 || !/^[A-Za-z0-9_-]+$/.test(parts[1]))
		throw invalid(`That is not a ${kind} file.`);
	const message = Buffer.from(`${prefix}.${parts[1]}`);
	ring ??= licenceKeys();
	const keys = ring;
	const signed = parts.slice(2).some((p) => {
		const m = SIG.exec(p);
		const k = m && keys.get(m[1]);
		return (
			!!m &&
			!revokedKids.has(m[1]) &&
			k?.class === keyClass &&
			verify(null, message, k.key, Buffer.from(m[2], 'base64url'))
		);
	});
	if (!signed) throw invalid(`The ${kind} signature is not valid.`);
	try {
		return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
	} catch {
		throw invalid(`That is not a ${kind} file.`);
	}
}

export function readLicence(raw: string): Licence {
	const doc = raw.trim();
	if (Buffer.byteLength(doc) > LICENCE_MAX_BYTES) throw invalid('That licence file is too large.');
	const known = parsedDocs.get(doc);
	if (known) return known;
	const parsed = licenceSchema.safeParse(openDocument(LICENCE_PREFIX, doc, 'licence', 'licence'));
	if (!parsed.success) throw invalid(`The licence is not valid: ${parsed.error.issues[0]?.message ?? 'bad format'}.`);
	if (parsedDocs.size >= MAX_CACHED) parsedDocs.clear();
	parsedDocs.set(doc, parsed.data);
	return parsed.data;
}

export function readLease(raw: string): Lease {
	const doc = raw.trim();
	if (Buffer.byteLength(doc) > LEASE_MAX_BYTES) throw invalid('That lease is too large.');
	const parsed = leaseSchema.safeParse(openDocument(LEASE_PREFIX, doc, 'lease', 'lease'));
	if (!parsed.success) throw invalid(`The lease is not valid: ${parsed.error.issues[0]?.message ?? 'bad format'}.`);
	return parsed.data;
}

const bodyOf = (doc: string) => doc.trim().split('.')[1];
const RANK: Record<LicenceState, number> = { active: 0, grace: 1, restricted: 2 };
type Window = Pick<Entitlement, 'state' | 'reasons' | 'graceUntil' | 'cause' | 'floor'>;

const worse = (a: Window, b: Window): Window => {
	const [x, y] = RANK[b.state] > RANK[a.state] ? [b, a] : [a, b];
	const graceUntil =
		x.state === 'grace' && y.state === 'grace' && y.graceUntil && x.graceUntil && y.graceUntil < x.graceUntil
			? y.graceUntil
			: x.graceUntil;
	return { ...x, reasons: [...new Set([...x.reasons, ...y.reasons])], graceUntil };
};

const LEASE_REASON = { active: 'lease', revoked: 'revoked', clone_suspected: 'clone', rebind_required: 'rebind' };

function leaseWindow(l: Licence, lease: Lease | undefined, now: number): Window {
	const restricted = (reason: string) => ({
		state: 'restricted' as const,
		reasons: [reason],
		graceUntil: null,
		cause: l
	});
	if (!lease) return restricted('not_activated');
	const reason = LEASE_REASON[lease.status];
	if (lease.status === 'revoked') return restricted(reason);
	if (lease.status === 'active' && now <= Date.parse(lease.expires_at))
		return { state: 'active', reasons: [], graceUntil: null, cause: l };
	const graceUntil = lease.grace_until
		? Date.parse(lease.grace_until)
		: Date.parse(lease.expires_at) + l.grace_days * DAY;
	return now <= graceUntil
		? { state: 'grace', reasons: [reason], graceUntil: new Date(graceUntil), cause: l }
		: restricted(reason);
}

const windowOf = (l: Licence, now: number, leases: Lease[]): Window =>
	l.mode === 'online'
		? worse(
				termsWindow(l, now),
				leaseWindow(
					l,
					leases.find((x) => x.licence_id === l.id && x.instance_id === l.instance_id),
					now
				)
			)
		: termsWindow(l, now);

function termsWindow(l: Licence, now: number): Window {
	const restricted = (reason: string) => ({
		state: 'restricted' as const,
		reasons: [reason],
		graceUntil: null,
		cause: l
	});
	if (l.updates_until && l.updates_until < RELEASED_ON) return restricted('updates');
	if (now + CLOCK_TOLERANCE < Date.parse(l.starts_at)) return restricted('not_started');
	const active = { state: 'active' as const, reasons: [], graceUntil: null, cause: l };
	if (!l.expires_at) return active;
	const end = Date.parse(l.expires_at);
	if (now <= end) return active;
	const graceUntil = end + l.grace_days * DAY;
	return now <= graceUntil
		? { state: 'grace', reasons: ['expired'], graceUntil: new Date(graceUntil), cause: l }
		: restricted('expired');
}

const current = (docs: Licence[], now: number) =>
	docs.filter((l) => Date.parse(l.starts_at) - CLOCK_TOLERANCE <= now).sort((a, b) => b.version - a.version)[0] ??
	docs.sort((a, b) => a.version - b.version)[0];

function instanceWindow(
	docs: Licence[],
	leases: Lease[],
	now: number,
	clockFloor: number
): { inst: Licence | null; base: Window } {
	const inst = current(
		docs.filter((l) => l.scope === 'instance'),
		now
	);
	if (!inst)
		return { inst: null, base: { state: 'restricted', reasons: ['no_licence'], graceUntil: null, cause: null } };
	const floor = Math.max(
		clockFloor,
		...docs.map((l) => Date.parse(l.issued_at)),
		...leases.map((l) => Date.parse(l.issued_at))
	);
	if (now < floor - CLOCK_TOLERANCE)
		return {
			inst,
			base: { state: 'restricted', reasons: ['clock'], graceUntil: null, cause: inst, floor: new Date(floor) }
		};
	return { inst, base: windowOf(inst, now, leases) };
}

const lapsedOf = (chain: Licence[], licence: Licence | null): string[] => {
	if (!licence || licence.suites === '*') return [];
	const had = new Set(chain.flatMap((l) => (l.suites === '*' ? [...SUITES] : l.suites)));
	return [...had].filter((s) => !licence.suites.includes(s));
};

export const SEAT_GRACE_DAYS = 14;

type Judged = Omit<Entitlement, 'lapsedSuites'>;
type Input = {
	docs: Licence[];
	leases?: Lease[];
	instanceId: string;
	tenantId: string;
	rank: number | null;
	now: number;
	clockFloor?: number;
	seatsOverSince?: Date | null;
};

function overSeats(e: Judged, since: Date | null | undefined, now: number): Judged {
	if (!since || e.state === 'restricted') return e;
	const until = since.getTime() + SEAT_GRACE_DAYS * DAY;
	const reasons = [...e.reasons, 'seats'];
	if (e.state === 'grace' || now >= until) return { ...e, reasons };
	return { ...e, state: 'grace', reasons, graceUntil: new Date(until) };
}

export function evaluate(input: Input): Entitlement {
	const e = overSeats(judge(input), input.seatsOverSince, input.now);
	const docs = input.docs.filter((l) => l.instance_id === input.instanceId && l.id === e.licence?.id);
	return { ...e, lapsedSuites: lapsedOf(docs, e.licence) };
}

function judge(input: Input): Judged {
	const { instanceId, tenantId, now } = input;
	const docs = input.docs.filter(
		(l) => l.instance_id === instanceId && (l.scope === 'instance' || l.tenant_id === tenantId)
	);
	const leases = (input.leases ?? []).filter((l) => l.instance_id === instanceId);
	const { inst, base } = instanceWindow(docs, leases, now, input.clockFloor ?? 0);
	const host = inst?.host ?? false;
	const none = (reason: string, licence: Licence | null = null): Judged => ({
		state: 'restricted',
		reasons: [reason],
		licence,
		cause: licence,
		graceUntil: null,
		host
	});
	if (!inst) return none('no_licence');
	if (base.state === 'restricted') return { ...base, licence: inst, host };
	if (!host) {
		if (input.rank !== null && input.rank > (inst.max_tenants ?? 0)) return none('tenant_cap', inst);
		return { ...base, licence: inst, host };
	}
	const own = current(
		docs.filter((l) => l.scope === 'tenant'),
		now
	);
	if (!own) return none('no_licence');
	return { ...worse(windowOf(own, now, leases), base), licence: own, host };
}

const TTL = 60_000;
const cache = new Map<string, { at: number; value: Promise<Entitlement> }>();

export const bustLicences = () => cache.clear();

async function liveDocs(tenantIds: string[]) {
	const rows = await authPool()
		.db.select({ document: licences.document })
		.from(licences)
		.where(
			and(
				isNull(licences.removedAt),
				or(isNull(licences.boundTenantId), tenantIds.length ? inArray(licences.boundTenantId, tenantIds) : undefined)
			)
		);
	return rows.flatMap((r) => {
		try {
			return [readLicence(r.document)];
		} catch {
			return [];
		}
	});
}

async function liveLeases() {
	const rows = await authPool().db.select({ document: licenceLeases.document }).from(licenceLeases);
	return rows.flatMap((r) => {
		try {
			return [readLease(r.document)];
		} catch {
			return [];
		}
	});
}

async function tenantRows(tenantIds: string[], host: boolean) {
	type Row = { id: string; rank: number | null; over: string | null };
	const rows = host
		? await authPool().sql<Row[]>`
			select id, null::int as rank, seats_over_since as over from tenants where id = any(${tenantIds}::uuid[])`
		: await authPool().sql<Row[]>`
			select id, rank::int, seats_over_since as over from (
				select id, seats_over_since, row_number() over (order by created_at, id) as rank from tenants where status = 'active'
			) r where id = any(${tenantIds}::uuid[])`;
	return new Map(rows.map((r) => [r.id, { rank: r.rank, over: r.over ? new Date(r.over) : null }]));
}

export const raiseClock = async (): Promise<number> => {
	const [{ mark }] = await authPool().sql<{ mark: string | null }[]>`select raise_time_high_water() as mark`;
	return mark ? Date.parse(mark) : 0;
};

export async function checkSeatOverage(list: { id: string }[]): Promise<void> {
	const ids = list.map((t) => t.id);
	if (!ids.length) return;
	const states = await entitlements(ids);
	const host = [...states.values()].some((e) => e.host);
	const used = host
		? new Map(
				(await authPool().sql<{ tenant_id: string; seats: number }[]>`select * from licence_seats_by_tenant()`).map(
					(r) => [r.tenant_id, r.seats]
				)
			)
		: null;
	const total = used ? 0 : (await authPool().sql<{ seats: number }[]>`select seats from licence_usage(null)`)[0].seats;
	const over = ids.filter((id) => {
		const limit = states.get(id)?.licence?.seats;
		return limit !== undefined && (used?.get(id) ?? total) > limit;
	});
	await authPool().sql`
		update tenants set seats_over_since = case when id = any(${over}::uuid[]) then coalesce(seats_over_since, now()) end
		where id = any(${ids}::uuid[]) and (seats_over_since is null) = (id = any(${over}::uuid[]))`;
	bustLicences();
}

let verified: ReturnType<typeof instanceKey> | undefined;
export const verifiedKey = () =>
	(verified ??= instanceKey().catch((err) => {
		verified = undefined;
		throw err;
	}));

export async function entitlements(tenantIds: string[]): Promise<Map<string, Entitlement>> {
	await syncRevokedKids();
	const [key, docs, leases] = await Promise.all([verifiedKey(), liveDocs(tenantIds), liveLeases()]);
	const shared = docs.filter((l) => l.scope === 'instance');
	const byTenant = Map.groupBy(
		docs.filter((l) => l.scope === 'tenant'),
		(l) => l.tenant_id!
	);
	const host = shared.some((l) => l.instance_id === key.instanceId && l.host);
	const clockFloor = await raiseClock();
	const rows = tenantIds.length
		? await tenantRows(tenantIds, host)
		: new Map<string, { rank: number | null; over: Date | null }>();
	const now = Date.now();
	return new Map(
		tenantIds.map((id) => [
			id,
			evaluate({
				docs: [...shared, ...(byTenant.get(id) ?? [])],
				leases,
				instanceId: key.instanceId,
				tenantId: id,
				rank: rows.get(id)?.rank ?? null,
				now,
				clockFloor,
				seatsOverSince: rows.get(id)?.over
			})
		])
	);
}

export function entitlement(tenantId: string): Promise<Entitlement> {
	const hit = cache.get(tenantId);
	if (hit && Date.now() - hit.at < TTL) return hit.value;
	if (cache.size >= MAX_CACHED) cache.clear();
	const value = entitlements([tenantId]).then((m) => m.get(tenantId)!);
	value.catch(() => cache.delete(tenantId));
	cache.set(tenantId, { at: Date.now(), value });
	return value;
}

export type JobTenant = { id: string; slug: string; restricted: boolean };

const unverified = (err: unknown) => (err instanceof AppError ? null : Promise.reject(err));

export async function jobTenants(): Promise<JobTenant[]> {
	const list = await authPool()
		.db.select({ id: tenants.id, slug: tenants.slug })
		.from(tenants)
		.where(eq(tenants.status, 'active'));
	const states = await entitlements(list.map((t) => t.id)).catch(unverified);
	return list.map((t) => ({ ...t, restricted: !states || states.get(t.id)!.state === 'restricted' }));
}

export const tenantRestricted = (tenantId: string): Promise<boolean> =>
	entitlement(tenantId).then(
		(e) => e.state === 'restricted',
		(err) => (err instanceof AppError ? true : Promise.reject(err))
	);

export const LICENCE_BLOCKED = 'Your licence does not allow changes. Ask the owner to renew it.';

export async function assertWritable(tenantId: string): Promise<void> {
	if ((await entitlement(tenantId)).state === 'restricted')
		throw new AppError('licence_restricted', LICENCE_BLOCKED, 402);
}

export type Feature = (typeof FEATURES)[number];

type Granted = {
	features: readonly string[] | null;
	modules: readonly string[] | '*';
	suites: readonly string[] | '*';
	lapsed: readonly string[];
};
const UNLICENSED: Granted = { features: null, modules: '*', suites: '*', lapsed: [] };
const UNVERIFIED: Granted = { features: [], modules: [], suites: [], lapsed: [] };

async function granted(tenantId: string): Promise<Granted> {
	const e = await entitlement(tenantId).catch(unverified);
	if (!e) return UNVERIFIED;
	if (!e.licence) return UNLICENSED;
	return { ...e.licence, lapsed: e.lapsedSuites };
}

export const hasFeature = async (tenantId: string, feature: Feature): Promise<boolean> =>
	(await granted(tenantId)).features?.includes(feature) ?? true;

export async function grantFilter(tenantId: string): Promise<(p: Permission) => boolean> {
	const g = await granted(tenantId);
	return suiteAllows(g.suites, g.lapsed);
}

export const licensedModules = async (tenantId: string): Promise<readonly string[] | '*'> =>
	(await granted(tenantId)).modules;

export async function pathsOpen(tenantId: string, reading: boolean): Promise<(path: string) => boolean> {
	const g = await granted(tenantId);
	return (path) => {
		const s = suiteOfPath(path);
		return !s || g.suites === '*' || g.suites.includes(s) || (reading && g.lapsed.includes(s));
	};
}

export async function assertSeats(tx: Tx, tenantId: string, adding: number): Promise<void> {
	const e = await entitlement(tenantId);
	const limit = e.licence?.seats;
	if (limit === undefined) return;
	await tx.execute(sql`select pg_advisory_xact_lock(${LOCK.seats}, ${e.host ? sql`hashtext(${tenantId})` : sql`0`})`);
	if (adding <= 0) return;
	const [{ seats }] = await tx.execute<{ seats: number }>(
		sql`select seats from licence_usage(${e.host ? tenantId : null})`
	);
	if (seats + adding > limit)
		throw new AppError('seats_full', `Your licence covers ${limit} ${limit === 1 ? 'person' : 'people'}.`, 402);
}

export const lockSeats = (tx: Tx, tenantId: string) => assertSeats(tx, tenantId, 0);

export const RELEASE_NOT_COVERED =
	'This version is newer than your licence covers. Keep running the previous image or renew.';

export async function assertReleaseCovered(incoming: string | null): Promise<void> {
	const missing = (err: unknown) => (pgCode(err) === '42P01' ? [] : Promise.reject(err));
	const [stored, [me]] = await Promise.all([
		ownerPool().sql<
			{ document: string }[]
		>`select document from licences where removed_at is null and scope = 'instance'`.catch(missing),
		ownerPool().sql<{ instanceId: string }[]>`select instance_id as "instanceId" from instance`.catch(missing)
	]);
	const docs = [...stored.map((r) => r.document), ...(incoming ? [incoming] : [])].flatMap((d) => {
		try {
			return [readLicence(d)];
		} catch {
			return [];
		}
	});
	const inst = current(
		docs.filter((l) => l.scope === 'instance' && (!me || l.instance_id === me.instanceId)),
		Date.now()
	);
	if (inst?.updates_until && inst.updates_until < RELEASED_ON) throw new Error(RELEASE_NOT_COVERED);
}

export async function tenantSlot(): Promise<(tx: Tx) => Promise<void>> {
	await syncRevokedKids();
	const [key, docs, leases] = await Promise.all([verifiedKey(), liveDocs([]), liveLeases()]);
	const { inst, base } = instanceWindow(
		docs.filter((l) => l.instance_id === key.instanceId),
		leases.filter((l) => l.instance_id === key.instanceId),
		Date.now(),
		await raiseClock()
	);
	if (!inst || base.state === 'restricted')
		throw new AppError(
			'licence_restricted',
			'This server has no valid licence. Install one before adding an organisation.',
			402
		);
	if (inst.host) return async () => {};
	const max = inst.max_tenants ?? 0;
	return async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(${LOCK.tenants}, 0)`);
		const [{ tenants: used }] = await tx.execute<{ tenants: number }>(sql`select tenants from licence_usage(null)`);
		if (used >= max)
			throw new AppError('tenant_cap', `Your licence covers ${max} organisation${max === 1 ? '' : 's'}.`, 402);
	};
}

export async function installLicence(raw: string, actorUserId: string | null, opts: { scope?: Licence['scope'] } = {}) {
	await syncRevokedKids();
	const l = readLicence(raw);
	const doc = raw.trim();
	if (opts.scope && l.scope !== opts.scope)
		throw invalid('This licence is for one organisation; the platform admin installs it.');
	const { instanceId } = await verifiedKey();
	if (l.instance_id !== instanceId) throw invalid('This licence is for another installation.');
	const now = Date.now();
	if (Date.parse(l.issued_at) > now + CLOCK_TOLERANCE)
		throw invalid('This licence is issued in the future. Check the server clock (NTP).');
	if (Date.parse(l.starts_at) > now + CLOCK_TOLERANCE)
		throw invalid(`This licence starts on ${day(l.starts_at)}. Install it on or after that day.`);
	const result = await authPool().db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext('licence-install'))`);
		const [me] = await tx.select({ instanceId: instance.instanceId }).from(instance);
		if (me?.instanceId !== l.instance_id) throw invalid('This licence is for another installation.');
		if (l.tenant_id) {
			const [t] = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, l.tenant_id));
			if (!t) throw invalid('This licence is for an organisation that does not exist here.');
		}
		const bound = l.tenant_id ? eq(licences.boundTenantId, l.tenant_id) : isNull(licences.boundTenantId);
		const live = await tx
			.select({
				id: licences.id,
				licenceId: licences.licenceId,
				version: licences.version,
				document: licences.document
			})
			.from(licences)
			.where(and(eq(licences.scope, l.scope), bound, isNull(licences.removedAt)));
		const same = live.filter((r) => r.licenceId === l.id);
		if (same.some((r) => r.version > l.version)) throw invalid('A newer version of this licence is already installed.');
		if (same.some((r) => r.version === l.version)) {
			if (same.some((r) => r.version === l.version && bodyOf(r.document) === bodyOf(doc))) return 'unchanged' as const;
			throw invalid('A different licence with this version is already installed.');
		}
		const [prior] = await tx
			.select({ id: licences.id })
			.from(licences)
			.where(and(eq(licences.licenceId, l.id), gte(licences.version, l.version)));
		if (prior) throw invalid('This licence version was replaced earlier and cannot be installed again.');
		const newest = Math.max(
			0,
			...live.flatMap((r) => {
				try {
					return [Date.parse(readLicence(r.document).issued_at)];
				} catch {
					return [];
				}
			})
		);
		if (Date.parse(l.issued_at) < newest) throw invalid('A licence issued later is already installed.');
		if (l.clock_reset_at && same.length)
			await tx.execute(sql`select reset_time_high_water(${l.clock_reset_at}::timestamptz)`);
		await tx.execute(sql`select raise_time_high_water()`);
		const replaced = live.filter((r) => r.licenceId !== l.id).map((r) => r.id);
		if (replaced.length) await tx.update(licences).set({ removedAt: new Date() }).where(inArray(licences.id, replaced));
		await tx.insert(licences).values({
			scope: l.scope,
			boundTenantId: l.tenant_id ?? null,
			licenceId: l.id,
			version: l.version,
			document: doc
		});
		await tx.insert(platformAudit).values({
			actorUserId,
			action: 'licence.install',
			target: l.id,
			meta: { version: l.version, scope: l.scope, tenantId: l.tenant_id ?? null, replaced: replaced.length }
		});
		return 'installed' as const;
	});
	bustLicences();
	if (result === 'installed')
		await checkSeatOverage(
			await authPool().db.select({ id: tenants.id }).from(tenants).where(eq(tenants.status, 'active'))
		);
	return { licence: l, result };
}

const day = (iso: string | Date | null | undefined) => (iso ? new Date(iso).toISOString().slice(0, 10) : '');

const REASONS: Record<string, (e: Entitlement) => string> = {
	no_licence: () => 'There is no licence for this organisation.',
	not_activated: () => 'This online licence is not activated yet. Enter the activation code from your vendor.',
	revoked: () => 'The vendor revoked this licence.',
	lease: (e) =>
		e.state === 'grace'
			? `This server has not reached the licence portal recently. Changes stop on ${day(e.graceUntil)}.`
			: 'This server has not reached the licence portal for too long. Check LICENCE_PORTAL_URL and the network.',
	clone: (e) =>
		e.state === 'grace'
			? `Another server is using this licence. Changes stop on ${day(e.graceUntil)}.`
			: 'Another server is using this licence. Contact your vendor.',
	rebind: (e) =>
		e.state === 'grace'
			? `Confirm the new address of this server with your vendor. Changes stop on ${day(e.graceUntil)}.`
			: 'Confirm the new address of this server with your vendor.',
	updates: (e) =>
		`This version of the app was released after the licence's updates period (${e.cause?.updates_until}).`,
	not_started: (e) => `The licence starts on ${day(e.cause?.starts_at)}.`,
	expired: (e) =>
		e.state === 'grace'
			? `The licence expired on ${day(e.cause?.expires_at)}. Changes stop on ${day(e.graceUntil)}.`
			: `The licence expired on ${day(e.cause?.expires_at)}.`,
	clock: (e) =>
		`The server clock (${new Date().toISOString()}) is earlier than the licence allows (${e.floor?.toISOString()}). Fix the server time (NTP).`,
	seats: (e) =>
		`More people are active than the licence covers (${e.licence?.seats}). Adding people is refused; exit people or renew with more seats.`,
	tenant_cap: () => 'This organisation is beyond the number of organisations the licence allows.'
};

export const licenceNotice = (e: Entitlement): string | null =>
	e.state === 'active' && !e.reasons.length ? null : e.reasons.map((r) => REASONS[r]?.(e) ?? r).join(' ');

export const licenceSummary = (e: Entitlement) =>
	e.licence && {
		id: e.licence.id,
		version: e.licence.version,
		customer: e.licence.customer,
		plan: e.licence.plan,
		kind: e.licence.kind,
		mode: e.licence.mode,
		scope: e.licence.scope,
		expires: day(e.licence.expires_at) || null,
		seats: e.licence.seats,
		modules: e.licence.modules === '*' ? 'All' : String(e.licence.modules.length),
		features: e.licence.features
	};

export async function licenceFromForm(form: FormData): Promise<string> {
	const file = form.get('file');
	if (file instanceof File && file.size) {
		if (file.size > LICENCE_MAX_BYTES) throw invalid('That licence file is too large.');
		return file.text();
	}
	const text = form.get('licence');
	return typeof text === 'string' ? text : '';
}

export async function rebindNewIdentity(confirmId: string) {
	const fresh = newIdentity();
	const from = await ownerPool().db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext('licence-install'))`);
		const [row] = await tx.select({ instanceId: instance.instanceId }).from(instance).for('update');
		if (!row) throw new AppError('not_found', 'This installation has no identity yet. Run the migrate command.', 404);
		if (row.instanceId !== confirmId)
			throw new AppError(
				'confirm_mismatch',
				'That is not the instance id of this installation. Run licence-info and pass the id it shows.',
				409
			);
		await tx.update(instance).set(fresh);
		await tx.delete(licenceLeases);
		const removed = await tx
			.update(licences)
			.set({ removedAt: new Date() })
			.where(isNull(licences.removedAt))
			.returning({ id: licences.licenceId });
		await tx.insert(platformAudit).values({
			actorUserId: null,
			action: 'licence.rebind',
			target: fresh.instanceId,
			meta: { from: row.instanceId, removed: removed.map((r) => r.id) }
		});
		return row.instanceId;
	});
	bustLicences();
	return { from, to: fresh.instanceId };
}
