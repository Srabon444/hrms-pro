import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { MODULE_IDS, MODULES } from '../../modules';
import { SUITES } from '../../rbac/suites';
import { sha256 } from '../auth/crypto';
import { pgCode, UNIQUE_VIOLATION } from '../db/errors';
import { AppError } from '../errors';
import { readRequestCode, type LicenceRequest } from '../instance';
import { FEATURES, licenceSchema, readLicence, signLicence, type Licence } from '../licence';
import { record } from './audit';
import { portalPool } from './db';
import {
	confirmations,
	customers,
	licences,
	licenceVersions,
	staff,
	type RequestFacts,
	type StaffRole
} from './schema';
import { licenceSigners } from './signing';
import type { PortalTx, Staff } from './staff';

export const APPROVAL_SEATS = 500;
export const SIGNS_PER_HOUR = 30;
export const MAX_CLOCK_SKEW_MS = 60_000;

const db = () => portalPool().db;
const isUuid = (id: string) => z.uuid().safeParse(id).success;
const isVersion = (v: number) => Number.isInteger(v) && v >= 1 && v <= 1_000_000;
const licenceNotFound = () => new AppError('licence_not_found', 'Licence not found.', 404);
const conflict = (code: string, message: string) => new AppError(code, message, 409);

function requireRole(actor: Staff, roles: StaffRole[], message: string) {
	if (!roles.some((r) => actor.roles.includes(r))) throw new AppError('forbidden', message, 403);
}

const customerInput = z.object({
	name: z.string().trim().min(1).max(200),
	contact: z.string().trim().max(200)
});

export async function createCustomer(input: z.input<typeof customerInput>, actor: Staff) {
	requireRole(actor, ['issuer'], 'Only issuers can add customers.');
	const parsed = customerInput.safeParse(input);
	if (!parsed.success) throw new AppError('invalid_customer', 'Enter a customer name of at most 200 characters.');
	const id = randomUUID();
	try {
		await db().transaction(async (tx) => {
			await tx.insert(customers).values({ id, ...parsed.data });
			await record(tx, actor.id, 'customer.create', id, { name: parsed.data.name });
		});
	} catch (err) {
		if (pgCode(err) === UNIQUE_VIOLATION)
			throw conflict('customer_exists', 'A customer with this name already exists.');
		throw err;
	}
	return id;
}

export async function setCustomerContact(id: string, contact: string, actor: Staff) {
	requireRole(actor, ['issuer'], 'Only issuers can change customers.');
	const parsed = customerInput.shape.contact.safeParse(contact);
	if (!isUuid(id) || !parsed.success)
		throw new AppError('invalid_customer', 'Enter a contact of at most 200 characters.');
	await db().transaction(async (tx) => {
		const [old] = await tx
			.select({ contact: customers.contact })
			.from(customers)
			.where(eq(customers.id, id))
			.for('update');
		if (!old) throw new AppError('customer_not_found', 'Customer not found.', 404);
		if (old.contact === parsed.data) return;
		await tx.update(customers).set({ contact: parsed.data }).where(eq(customers.id, id));
		await tx
			.update(confirmations)
			.set({ expiresAt: sql`now()` })
			.where(
				and(
					inArray(
						confirmations.licenceId,
						tx.select({ id: licences.id }).from(licences).where(eq(licences.customerId, id))
					),
					isNull(confirmations.usedAt),
					gt(confirmations.expiresAt, sql`now()`)
				)
			);
		await record(tx, actor.id, 'customer.contact', id, { from: old.contact, to: parsed.data });
	});
}

export const listCustomers = () =>
	db()
		.select({
			id: customers.id,
			name: customers.name,
			contact: customers.contact,
			licences: sql<number>`(select count(*)::int from ${licences} l where l.customer_id = ${customers.id})`
		})
		.from(customers)
		.orderBy(sql`lower(${customers.name})`);

const day = z.iso.date();
const optionalDay = z.union([z.literal(''), day]).transform((d) => d || null);
const ids = <T extends string>(all: readonly [T, ...T[]]) =>
	z.union([z.literal('*'), z.array(z.enum(all)).transform((list) => [...new Set(list)])]);

const count = (min: number, max: number) =>
	z.union([z.number(), z.string().trim().min(1).transform(Number)]).pipe(z.number().int().min(min).max(max));

const termsSchema = z.object({
	kind: z.enum(['trial', 'subscription', 'perpetual', 'sandbox']),
	mode: z.enum(['online', 'offline']),
	plan: z.string().trim().max(100),
	seats: count(0, 100_000_000),
	startsOn: day,
	expiresOn: optionalDay,
	updatesUntil: optionalDay,
	suites: ids(SUITES),
	modules: ids(MODULE_IDS as [string, ...string[]]),
	features: z.array(z.enum(FEATURES)).transform((list) => [...new Set(list)]),
	maxTenants: count(1, 1_000_000),
	host: z.boolean(),
	graceDays: count(0, 90),
	leaseDays: count(1, 365),
	clockReset: z.boolean()
});
export type Terms = z.input<typeof termsSchema>;

const newSchema = z.object({
	customerId: z.uuid(),
	requestCode: z.string(),
	scope: z.enum(['instance', 'tenant']),
	tenantId: z.union([z.literal(''), z.uuid()]).transform((t) => t || null)
});

function termsOf(input: Terms) {
	const parsed = termsSchema.safeParse(input);
	if (!parsed.success)
		throw new AppError(
			'invalid_terms',
			`Check the licence terms: ${parsed.error.issues.map((i) => i.path.join('.') || i.message).join(', ')}.`
		);
	return parsed.data;
}

type Binding = {
	id: string;
	version: number;
	customer: string;
	scope: Licence['scope'];
	instanceId: string;
	tenantId: string | null;
};

function payloadOf(b: Binding, t: z.infer<typeof termsSchema>, issuedAt: string): Licence {
	const draft: Licence = {
		v: 1,
		id: b.id,
		version: b.version,
		customer: b.customer,
		plan: t.plan,
		kind: t.kind,
		mode: t.mode,
		scope: b.scope,
		instance_id: b.instanceId,
		...(b.tenantId ? { tenant_id: b.tenantId } : {}),
		issued_at: issuedAt,
		starts_at: `${t.startsOn}T00:00:00.000Z`,
		expires_at: t.expiresOn ? `${t.expiresOn}T00:00:00.000Z` : null,
		updates_until: t.updatesUntil,
		seats: t.seats,
		modules: t.modules,
		suites: t.suites,
		features: t.features,
		...(b.scope === 'instance' ? { max_tenants: t.maxTenants, host: t.host } : {}),
		grace_days: t.graceDays,
		lease_days: t.leaseDays,
		...(t.clockReset ? { clock_reset_at: issuedAt } : {})
	};
	const checked = licenceSchema.safeParse(draft);
	if (!checked.success)
		throw new AppError(
			'invalid_terms',
			`Check the licence terms: ${checked.error.issues.map((i) => i.message).join('; ')}.`
		);
	return checked.data;
}

export const needsApproval = (l: Licence) =>
	l.kind === 'perpetual' || l.mode === 'offline' || l.seats > APPROVAL_SEATS || !!l.clock_reset_at;

async function checkTerms(tx: PortalTx, customerId: string, l: Licence, request: RequestFacts | null) {
	if (l.expires_at && Date.parse(l.expires_at) <= Date.parse(l.issued_at))
		throw new AppError('invalid_terms', 'This licence would already be expired. Pick a later expiry date.');
	if (request && l.kind === 'perpetual' && l.updates_until && request.released_on > l.updates_until)
		throw new AppError(
			'release_not_covered',
			`This install runs a release from ${request.released_on}, after the updates period ends on ${l.updates_until}.`
		);
	if (l.kind !== 'sandbox') return;
	const [cap] = await tx.execute<{ seats: number | null }>(sql`
		select max(s.seats)::int as seats from (
			select distinct on (v.licence_id) (v.payload->>'seats')::int as seats, v.payload->>'kind' as kind
			from ${licenceVersions} v join ${licences} l on l.id = v.licence_id
			where l.customer_id = ${customerId} and l.revoked_at is null and v.status = 'signed'
			order by v.licence_id, v.version desc
		) s where s.kind not in ('sandbox', 'trial')`);
	if (cap?.seats == null)
		throw conflict('no_production_licence', 'Issue a production licence for this customer before a sandbox.');
	if (l.seats > cap.seats)
		throw new AppError('sandbox_seats', `A sandbox can have at most ${cap.seats} seats, as many as production.`);
}

export async function dbClockSkew(tx: PortalTx) {
	const [{ ms }] = await tx.execute<{ ms: string }>(
		sql`select (extract(epoch from clock_timestamp()) * 1000)::bigint::text as ms`
	);
	return Math.abs(Date.now() - Number(ms));
}

async function signVersion(tx: PortalTx, versionId: string, signer: Staff | null) {
	const signers = licenceSigners();
	await tx.execute(sql`select pg_advisory_xact_lock(hashtext('portal-sign'))`);
	const skew = await dbClockSkew(tx);
	if (skew > MAX_CLOCK_SKEW_MS)
		throw new AppError(
			'clock_skew',
			`The portal clock is ${Math.round(skew / 1000)} seconds away from the database clock. Fix NTP before signing.`,
			503
		);
	const [{ n }] = signer
		? await tx
				.select({ n: sql<number>`count(*)::int` })
				.from(licenceVersions)
				.where(
					and(
						eq(licenceVersions.decidedBy, signer.id),
						eq(licenceVersions.status, 'signed'),
						gt(licenceVersions.decidedAt, sql`now() - interval '1 hour'`)
					)
				)
		: [{ n: 0 }];
	if (n >= SIGNS_PER_HOUR)
		throw new AppError('sign_limit', `You can sign at most ${SIGNS_PER_HOUR} licences an hour. Try again later.`, 429);
	const [row] = await tx
		.select({
			payload: licenceVersions.payload,
			clockReset: licenceVersions.clockReset,
			request: licenceVersions.request,
			customerId: licences.customerId
		})
		.from(licenceVersions)
		.innerJoin(licences, eq(licences.id, licenceVersions.licenceId))
		.where(eq(licenceVersions.id, versionId));
	const issuedAt = new Date().toISOString();
	const payload = licenceSchema.parse({
		...row.payload,
		issued_at: issuedAt,
		...(row.clockReset ? { clock_reset_at: issuedAt } : {})
	});
	await checkTerms(tx, row.customerId, payload, row.request);
	const document = signLicence(payload, signers);
	readLicence(document);
	const documentHash = sha256(document);
	await tx
		.update(licenceVersions)
		.set({ status: 'signed', payload, document, documentHash, decidedBy: signer?.id ?? null, decidedAt: new Date() })
		.where(eq(licenceVersions.id, versionId));
	await record(tx, signer?.id ?? null, 'licence.sign', payload.id, {
		version: payload.version,
		hash: documentHash,
		kids: signers.map((s) => s.kid)
	});
}

type Requested = { licenceId: string; version: number; status: 'pending' | 'signed' };

async function addVersion(
	tx: PortalTx,
	b: Binding & { customerId: string },
	terms: z.infer<typeof termsSchema>,
	request: LicenceRequest | null,
	actor: Staff
): Promise<Requested> {
	const facts = request && { tenants: request.tenants, seats: request.seats, released_on: request.released_on };
	const payload = payloadOf(b, terms, new Date().toISOString());
	const approval = needsApproval(payload);
	if (approval) await checkTerms(tx, b.customerId, payload, facts);
	const versionId = randomUUID();
	try {
		await tx.insert(licenceVersions).values({
			id: versionId,
			licenceId: b.id,
			version: b.version,
			status: 'pending',
			payload,
			request: facts,
			needsApproval: approval,
			clockReset: terms.clockReset,
			requestedBy: actor.id
		});
	} catch (err) {
		if (pgCode(err) === UNIQUE_VIOLATION)
			throw conflict('pending_exists', 'This licence already has a version waiting for approval.');
		throw err;
	}
	await record(tx, actor.id, 'licence.request', b.id, { version: b.version, approval });
	if (!approval) await signVersion(tx, versionId, actor);
	return { licenceId: b.id, version: b.version, status: approval ? 'pending' : 'signed' };
}

const inTx = <T>(fn: (tx: PortalTx) => Promise<T>) => db().transaction(fn);

export async function issueLicence(input: z.input<typeof newSchema> & { terms: Terms }, actor: Staff) {
	requireRole(actor, ['issuer'], 'Only issuers can issue licences.');
	const parsed = newSchema.safeParse(input);
	if (!parsed.success)
		throw new AppError('invalid_licence', 'Choose a customer, paste a request code and pick a scope.');
	const { customerId, scope, tenantId } = parsed.data;
	if ((scope === 'tenant') !== !!tenantId)
		throw new AppError(
			'invalid_licence',
			'A tenant licence needs the organisation id, and only a tenant licence takes one.'
		);
	const request = readRequestCode(parsed.data.requestCode);
	const terms = termsOf(input.terms);
	return inTx(async (tx) => {
		const [customer] = await tx
			.select({ name: customers.name })
			.from(customers)
			.where(eq(customers.id, customerId))
			.for('share');
		if (!customer) throw new AppError('customer_not_found', 'Customer not found.', 404);
		const id = randomUUID();
		await tx
			.insert(licences)
			.values({ id, customerId, scope, instanceId: request.instance_id, tenantId })
			.catch((err) => {
				if (pgCode(err) === UNIQUE_VIOLATION)
					throw conflict(
						'licence_exists',
						'This install already has a licence. Renew or change it, or revoke it first.'
					);
				throw err;
			});
		return addVersion(
			tx,
			{ id, version: 1, customerId, customer: customer.name, scope, instanceId: request.instance_id, tenantId },
			terms,
			request,
			actor
		);
	});
}

async function lockLicence(tx: PortalTx, id: string) {
	if (!isUuid(id)) throw licenceNotFound();
	const [row] = await tx
		.select({ licence: licences, customer: customers.name })
		.from(licences)
		.innerJoin(customers, eq(customers.id, licences.customerId))
		.where(eq(licences.id, id))
		.for('update', { of: licences });
	if (!row) throw licenceNotFound();
	if (row.licence.revokedAt) throw conflict('licence_revoked', 'This licence is revoked.');
	return row;
}

export async function reviseLicence(id: string, input: { requestCode: string; terms: Terms }, actor: Staff) {
	requireRole(actor, ['issuer'], 'Only issuers can issue licences.');
	const terms = termsOf(input.terms);
	const request = input.requestCode.trim() ? readRequestCode(input.requestCode) : null;
	return inTx(async (tx) => {
		const { licence, customer } = await lockLicence(tx, id);
		if (request && request.instance_id !== licence.instanceId)
			throw new AppError('other_instance', 'That request code is from another install than this licence.');
		const [{ last }] = await tx
			.select({ last: sql<number>`coalesce(max(${licenceVersions.version}), 0)::int` })
			.from(licenceVersions)
			.where(eq(licenceVersions.licenceId, id));
		return addVersion(tx, { ...licence, version: last + 1, customer }, terms, request, actor);
	});
}

async function lockPending(tx: PortalTx, licenceId: string, version: number) {
	if (!isVersion(version)) throw licenceNotFound();
	await lockLicence(tx, licenceId);
	const [row] = await tx
		.select()
		.from(licenceVersions)
		.where(and(eq(licenceVersions.licenceId, licenceId), eq(licenceVersions.version, version)))
		.for('update');
	if (!row) throw licenceNotFound();
	if (row.status !== 'pending') throw conflict('not_pending', 'This version is no longer waiting for approval.');
	return row;
}

export async function approveVersion(licenceId: string, version: number, actor: Staff) {
	requireRole(actor, ['approver'], 'Only approvers can approve licences.');
	await inTx(async (tx) => {
		const row = await lockPending(tx, licenceId, version);
		if (row.requestedBy === actor.id)
			throw new AppError('own_request', 'Someone other than the requester has to approve this licence.', 403);
		await record(tx, actor.id, 'licence.approve', licenceId, { version });
		await signVersion(tx, row.id, actor);
	});
}

export async function rejectVersion(licenceId: string, version: number, actor: Staff) {
	await inTx(async (tx) => {
		const row = await lockPending(tx, licenceId, version);
		if (row.requestedBy !== actor.id)
			requireRole(actor, ['approver'], 'Only approvers or the requester can reject it.');
		await tx
			.update(licenceVersions)
			.set({ status: 'rejected', decidedBy: actor.id, decidedAt: new Date() })
			.where(eq(licenceVersions.id, row.id));
		await record(tx, actor.id, 'licence.reject', licenceId, { version });
	});
}

export async function revokeLicence(id: string, actor: Staff) {
	requireRole(actor, ['issuer', 'approver'], 'Only issuers and approvers can revoke licences.');
	await inTx(async (tx) => {
		await lockLicence(tx, id);
		await revokeIn(tx, id, actor.id);
	});
}

async function revokeIn(tx: PortalTx, id: string, actorId: string | null, meta: Record<string, unknown> = {}) {
	await tx.update(licences).set({ revokedAt: new Date() }).where(eq(licences.id, id));
	await tx
		.update(licenceVersions)
		.set({ status: 'rejected', decidedBy: actorId, decidedAt: new Date() })
		.where(and(eq(licenceVersions.licenceId, id), eq(licenceVersions.status, 'pending')));
	await record(tx, actorId, 'licence.revoke', id, meta);
}

export const MOVES_PER_YEAR = 4;

const withoutClockReset = ({ clock_reset_at: _, ...rest }: Licence): Licence => rest;

export async function lockCustomerOf(tx: PortalTx, licenceId: string) {
	if (!isUuid(licenceId)) throw licenceNotFound();
	const [row] = await tx
		.select({ id: customers.id, name: customers.name, contact: customers.contact })
		.from(customers)
		.innerJoin(licences, eq(licences.customerId, customers.id))
		.where(eq(licences.id, licenceId))
		.for('no key update', { of: customers });
	if (!row) throw licenceNotFound();
	return row;
}

export async function checkMove(tx: PortalTx, licence: typeof licences.$inferSelect, instanceId: string) {
	const [current] = await tx
		.select({ payload: licenceVersions.payload })
		.from(licenceVersions)
		.where(and(eq(licenceVersions.licenceId, licence.id), eq(licenceVersions.status, 'signed')))
		.orderBy(desc(licenceVersions.version))
		.limit(1);
	if (current?.payload.mode !== 'online')
		throw conflict('not_online', 'Only an online licence can move by itself. Ask your vendor.');
	if (licence.instanceId === instanceId) throw conflict('same_install', 'This licence is already on this server.');
	if (current.payload.expires_at && Date.parse(current.payload.expires_at) <= Date.now())
		throw conflict('licence_expired', 'This licence has expired. Ask your vendor to renew it.');
	const [taken] = await tx
		.select({ id: licences.id })
		.from(licences)
		.where(
			and(
				eq(licences.instanceId, instanceId),
				eq(licences.scope, licence.scope),
				sql`coalesce(${licences.tenantId}::text, '') = ${licence.tenantId ?? ''}`,
				isNull(licences.revokedAt)
			)
		);
	if (taken) throw conflict('install_has_licence', 'That server already has a live licence. Ask your vendor.');
	if (current.payload.kind !== 'sandbox') {
		const [{ n }] = await tx.execute<{ n: number }>(sql`
			select count(*)::int as n from ${licences} l
			join ${licenceVersions} v on v.licence_id = l.id and v.version = 1
			where l.customer_id = ${licence.customerId} and l.moved_from is not null
				and l.created_at > now() - interval '365 days' and v.payload->>'kind' <> 'sandbox'`);
		if (n >= MOVES_PER_YEAR)
			throw conflict(
				'move_limit',
				`This customer's licences moved ${MOVES_PER_YEAR} times in the last year. Ask your vendor to move it.`
			);
	}
	return current.payload;
}

export async function moveLicence(tx: PortalTx, id: string, instanceId: string) {
	await lockCustomerOf(tx, id);
	const { licence } = await lockLicence(tx, id);
	const payload = await checkMove(tx, licence, instanceId);
	const movedId = randomUUID();
	const versionId = randomUUID();
	try {
		await tx.insert(licences).values({
			id: movedId,
			customerId: licence.customerId,
			scope: licence.scope,
			instanceId,
			tenantId: licence.tenantId,
			movedFrom: id
		});
	} catch (err) {
		if (pgCode(err) === UNIQUE_VIOLATION)
			throw conflict('install_has_licence', 'That server already has a live licence. Ask your vendor.');
		throw err;
	}
	await tx.insert(licenceVersions).values({
		id: versionId,
		licenceId: movedId,
		version: 1,
		status: 'pending',
		payload: { ...withoutClockReset(payload), id: movedId, version: 1, instance_id: instanceId },
		needsApproval: false,
		requestedBy: null
	});
	await record(tx, null, 'licence.request', movedId, { version: 1, moved_from: id });
	await signVersion(tx, versionId, null);
	await revokeIn(tx, id, null, { moved_to: movedId });
	return movedId;
}

export async function downloadLicence(id: string, version: number, actor: Staff) {
	if (!isUuid(id) || !isVersion(version)) throw licenceNotFound();
	return inTx(async (tx) => {
		const [row] = await tx
			.select({ document: licenceVersions.document, revokedAt: licences.revokedAt })
			.from(licenceVersions)
			.innerJoin(licences, eq(licences.id, licenceVersions.licenceId))
			.where(
				and(
					eq(licenceVersions.licenceId, id),
					eq(licenceVersions.version, version),
					eq(licenceVersions.status, 'signed')
				)
			);
		if (!row?.document) throw licenceNotFound();
		if (row.revokedAt) throw conflict('licence_revoked', 'This licence is revoked.');
		await record(tx, actor.id, 'licence.download', id, { version });
		return row.document;
	});
}

const latest = alias(licenceVersions, 'latest');

export const listLicences = () =>
	db()
		.select({
			id: licences.id,
			customer: customers.name,
			scope: licences.scope,
			revokedAt: licences.revokedAt,
			version: latest.version,
			status: latest.status,
			payload: latest.payload,
			pending: sql<boolean>`exists (select 1 from ${licenceVersions} p where p.licence_id = ${licences.id} and p.status = 'pending')`
		})
		.from(licences)
		.innerJoin(customers, eq(customers.id, licences.customerId))
		.leftJoin(
			latest,
			eq(
				latest.id,
				sql`(select v.id from ${licenceVersions} v where v.licence_id = ${licences.id} and v.status <> 'rejected' order by v.version desc limit 1)`
			)
		)
		.orderBy(desc(licences.createdAt))
		.limit(500);

export async function licenceDetail(id: string) {
	if (!isUuid(id)) throw licenceNotFound();
	const [head] = await db()
		.select({ licence: licences, customer: customers.name })
		.from(licences)
		.innerJoin(customers, eq(customers.id, licences.customerId))
		.where(eq(licences.id, id));
	if (!head) throw licenceNotFound();
	const requester = alias(staff, 'requester');
	const decider = alias(staff, 'decider');
	const versions = await db()
		.select({
			version: licenceVersions.version,
			status: licenceVersions.status,
			payload: licenceVersions.payload,
			request: licenceVersions.request,
			needsApproval: licenceVersions.needsApproval,
			documentHash: licenceVersions.documentHash,
			requestedBy: licenceVersions.requestedBy,
			requester: sql<string>`coalesce(${requester.name}, 'the licence contact')`,
			requestedAt: licenceVersions.requestedAt,
			decider: decider.name,
			decidedAt: licenceVersions.decidedAt
		})
		.from(licenceVersions)
		.leftJoin(requester, eq(requester.id, licenceVersions.requestedBy))
		.leftJoin(decider, eq(decider.id, licenceVersions.decidedBy))
		.where(eq(licenceVersions.licenceId, id))
		.orderBy(desc(licenceVersions.version));
	return { ...head.licence, customer: head.customer, versions };
}

export const pendingApprovals = (actor: Staff) =>
	db()
		.select({ licenceId: licenceVersions.licenceId, version: licenceVersions.version, customer: customers.name })
		.from(licenceVersions)
		.innerJoin(licences, eq(licences.id, licenceVersions.licenceId))
		.innerJoin(customers, eq(customers.id, licences.customerId))
		.where(and(eq(licenceVersions.status, 'pending'), ne(licenceVersions.requestedBy, actor.id)))
		.orderBy(licenceVersions.requestedAt)
		.limit(100);

const list = (form: FormData, name: string) => (form.get(`${name}All`) ? '*' : form.getAll(name).map(String));

export const termsFromForm = (form: FormData): Terms => ({
	kind: String(form.get('kind') ?? '') as Terms['kind'],
	mode: String(form.get('mode') ?? '') as Terms['mode'],
	plan: String(form.get('plan') ?? ''),
	seats: String(form.get('seats') ?? ''),
	startsOn: String(form.get('startsOn') ?? ''),
	expiresOn: String(form.get('expiresOn') ?? ''),
	updatesUntil: String(form.get('updatesUntil') ?? ''),
	suites: list(form, 'suites') as Terms['suites'],
	modules: list(form, 'modules') as Terms['modules'],
	features: form.getAll('features').map(String) as Terms['features'],
	maxTenants: String(form.get('maxTenants') ?? '1'),
	host: form.get('host') === 'on',
	graceDays: String(form.get('graceDays') ?? ''),
	leaseDays: String(form.get('leaseDays') ?? ''),
	clockReset: form.get('clockReset') === 'on'
});

const dateOnly = (iso: string | null) => (iso ? iso.slice(0, 10) : '');

export function defaultTerms(): Terms {
	const now = Date.now();
	return {
		kind: 'subscription',
		mode: 'offline',
		plan: '',
		seats: 50,
		startsOn: dateOnly(new Date(now).toISOString()),
		expiresOn: dateOnly(new Date(now + 365 * 86_400_000).toISOString()),
		updatesUntil: '',
		suites: '*',
		modules: '*',
		features: [],
		maxTenants: 1,
		host: false,
		graceDays: 14,
		leaseDays: 30,
		clockReset: false
	};
}

export const termsOfLicence = (l: Licence): Terms => ({
	kind: l.kind,
	mode: l.mode,
	plan: l.plan,
	seats: l.seats,
	startsOn: dateOnly(l.starts_at),
	expiresOn: dateOnly(l.expires_at),
	updatesUntil: l.updates_until ?? '',
	suites: l.suites as Terms['suites'],
	modules: l.modules as Terms['modules'],
	features: l.features,
	maxTenants: l.max_tenants ?? 1,
	host: l.host ?? false,
	graceDays: l.grace_days,
	leaseDays: l.lease_days,
	clockReset: false
});

export const licenceChoices = () => ({
	suites: SUITES,
	modules: MODULE_IDS.map((id) => ({ id, label: MODULES[id].label })),
	features: FEATURES
});
