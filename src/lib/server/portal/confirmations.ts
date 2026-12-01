import nodemailer, { type Transporter } from 'nodemailer';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { randomToken, sha256 } from '../auth/crypto';
import { AppError } from '../errors';
import { localHit } from '../ratelimit';
import { moveRequest } from '../activation';
import { newActivationCode, readRequest, REBIND_GRACE_DAYS } from './activations';
import { checkMove, lockCustomerOf, moveLicence } from './licences';
import { record } from './audit';
import { portalConfig } from './config';
import { portalPool } from './db';
import { activations, confirmations, customers, licences, type ConfirmKind } from './schema';
import type { Staff } from './staff';

export const CONFIRM_HOURS = 72;
export const CONFIRMS_PER_IP_MIN = 20;

const db = () => portalPool().db;
const isUuid = (id: string) => z.uuid().safeParse(id).success;
const conflict = (code: string, message: string) => new AppError(code, message, 409);
const badLink = () => new AppError('confirm_invalid', 'This link is not valid or has expired.', 404);
let transport: Transporter | undefined;

const MAIL: Record<ConfirmKind, { subject: string; body: (detail: string) => string }> = {
	address: {
		subject: 'Confirm the new address of your HRMS server',
		body: (url) =>
			`Your HRMS server now reports the address ${url}. If you moved it there, confirm the new address with the link below. Until it is confirmed, the server keeps working for ${REBIND_GRACE_DAYS} days from the move, then stops accepting changes.`
	},
	restore: {
		subject: 'Confirm that you restored your HRMS server from a backup',
		body: () =>
			'A second copy of your HRMS server contacted the licence portal. If you restored the server from a backup and the old server is gone, confirm it with the link below so the restored server keeps its licence.'
	},
	move: {
		subject: 'Confirm moving your HRMS licence to a new server',
		body: (detail) =>
			`A new HRMS server at ${movedTo(detail).app_url} asked for your licence. If you are moving to that server, confirm with the link below: the page then shows an activation code to enter on the new server, and the old server loses the licence.`
	}
};

function mailer() {
	const { PORTAL_SMTP_URL, PORTAL_URL } = portalConfig();
	if (!PORTAL_SMTP_URL || !PORTAL_URL)
		throw new AppError(
			'no_mail',
			'The portal cannot send email. Set PORTAL_URL and PORTAL_SMTP_URL, then try again.',
			503
		);
	transport ??= nodemailer.createTransport(PORTAL_SMTP_URL);
	return { transport, base: PORTAL_URL };
}

type Sent = {
	kind: ConfirmKind;
	token: string;
	licenceId: string;
	activationId: string | null;
	actorId: string | null;
	to: string;
	customer: string;
	detail: string;
	id: string;
	createdAt: Date;
};

async function deliver(s: Sent, base: string, transport: Transporter) {
	await transport
		.sendMail({
			from: portalConfig().PORTAL_MAIL_FROM,
			to: s.to,
			subject: MAIL[s.kind].subject,
			text: [
				`Hello ${s.customer},`,
				MAIL[s.kind].body(s.detail),
				`${new URL(`/portal/confirm/${s.token}`, base).href}`,
				`The link works once, within ${CONFIRM_HOURS} hours. If you did not expect this email, ignore it and tell your vendor.`
			].join('\n\n')
		})
		.catch(async () => {
			await db().delete(confirmations).where(eq(confirmations.id, s.id));
			throw new AppError('mail_failed', 'The confirmation email could not be sent. Check PORTAL_SMTP_URL.', 502);
		});
	await db().transaction(async (tx) => {
		if (s.kind !== 'move')
			await tx
				.update(confirmations)
				.set({ expiresAt: sql`now()` })
				.where(
					and(
						s.activationId ? eq(confirmations.activationId, s.activationId) : eq(confirmations.licenceId, s.licenceId),
						eq(confirmations.kind, s.kind),
						lt(confirmations.createdAt, s.createdAt),
						isNull(confirmations.usedAt),
						gt(confirmations.expiresAt, sql`now()`)
					)
				);
		await record(tx, s.actorId, 'licence.confirmation_sent', s.licenceId, {
			activation: s.activationId,
			kind: s.kind
		});
	});
}

const contactOf = (customer: string, contact: string, missing: string) => {
	const to = z.email().safeParse(contact.trim());
	if (!to.success) throw conflict('no_contact', missing.replace('{customer}', customer));
	return to.data;
};

const expiry = () => new Date(Date.now() + CONFIRM_HOURS * 3_600_000);

export async function sendConfirmation(licenceId: string, activationId: string, kind: ConfirmKind, actor: Staff) {
	if (!actor.roles.includes('issuer')) throw new AppError('forbidden', 'Only issuers can send confirmations.', 403);
	if (!isUuid(licenceId) || !isUuid(activationId) || (kind !== 'address' && kind !== 'restore'))
		throw new AppError('not_found', 'Activation not found.', 404);
	const { transport, base } = mailer();
	const token = randomToken();
	const sent = await db().transaction(async (tx) => {
		const customer = await lockCustomerOf(tx, licenceId);
		const [row] = await tx
			.select({ a: activations, revokedAt: licences.revokedAt })
			.from(activations)
			.innerJoin(licences, eq(licences.id, activations.licenceId))
			.where(and(eq(activations.id, activationId), eq(activations.licenceId, licenceId)))
			.for('update', { of: activations });
		if (!row || !row.a.activatedAt) throw new AppError('not_found', 'Activation not found.', 404);
		if (row.revokedAt || row.a.revokedAt) throw conflict('licence_revoked', 'This activation is no longer live.');
		const detail = kind === 'address' ? row.a.pendingUrl : row.a.cloneUntil ? '' : null;
		if (detail === null)
			throw conflict(
				'nothing_to_confirm',
				kind === 'address' ? 'This server has not reported a new address.' : 'No second copy of this server is waiting.'
			);
		const to = contactOf(
			customer.name,
			customer.contact,
			"Set the email address of {customer}'s licence contact on the Customers page."
		);
		const [made] = await tx
			.insert(confirmations)
			.values({
				tokenHash: sha256(token),
				licenceId,
				activationId,
				kind,
				detail,
				sentTo: to,
				createdBy: actor.id,
				expiresAt: expiry()
			})
			.returning({ id: confirmations.id, createdAt: confirmations.createdAt });
		return { to, customer: customer.name, detail, ...made };
	});
	await deliver({ ...sent, kind, token, licenceId, activationId, actorId: actor.id }, base, transport);
	return sent.to;
}

export const MOVE_EVERY_MS = 3_600_000;

export async function requestMove(raw: string, signature: string | null) {
	const req = readRequest(raw, signature, moveRequest);
	const { transport, base } = mailer();
	const token = randomToken();
	const detail = JSON.stringify({ instance_id: req.instance_id, app_url: req.app_url });
	const sent = await db().transaction(async (tx) => {
		const customer = await lockCustomerOf(tx, req.licence_id);
		const [licence] = await tx.select().from(licences).where(eq(licences.id, req.licence_id)).for('update');
		if (!licence || licence.revokedAt) throw new AppError('licence_not_found', 'Licence not found.', 404);
		await checkMove(tx, licence, req.instance_id);
		const [recent] = await tx
			.select({ id: confirmations.id })
			.from(confirmations)
			.where(
				and(
					eq(confirmations.licenceId, licence.id),
					eq(confirmations.kind, 'move'),
					isNull(confirmations.usedAt),
					gt(confirmations.expiresAt, sql`now()`),
					gt(confirmations.createdAt, new Date(Date.now() - MOVE_EVERY_MS))
				)
			);
		if (recent)
			throw new AppError(
				'move_pending',
				'A confirmation email for moving this licence was sent less than an hour ago. Open it, or try later.',
				429
			);
		const to = contactOf(customer.name, customer.contact, 'This licence has no contact email. Ask your vendor.');
		const [made] = await tx
			.insert(confirmations)
			.values({
				tokenHash: sha256(token),
				licenceId: licence.id,
				kind: 'move',
				detail,
				sentTo: to,
				expiresAt: expiry()
			})
			.returning({ id: confirmations.id, createdAt: confirmations.createdAt });
		return { to, customer: customer.name, ...made };
	});
	await deliver(
		{ ...sent, kind: 'move', token, licenceId: req.licence_id, activationId: null, actorId: null, detail },
		base,
		transport
	);
	return { sent_to: 'the licence contact' };
}

const movedTo = (detail: string) => JSON.parse(detail) as { instance_id: string; app_url: string };

export async function confirmationView(token: string) {
	if (token.length > 100) return null;
	const [row] = await db()
		.select({ kind: confirmations.kind, detail: confirmations.detail, customer: customers.name })
		.from(confirmations)
		.innerJoin(licences, eq(licences.id, confirmations.licenceId))
		.innerJoin(customers, eq(customers.id, licences.customerId))
		.where(
			and(
				eq(confirmations.tokenHash, sha256(token)),
				isNull(confirmations.usedAt),
				gt(confirmations.expiresAt, sql`now()`),
				isNull(licences.revokedAt)
			)
		);
	if (!row) return null;
	return row.kind === 'move' ? { ...row, detail: movedTo(row.detail).app_url } : row;
}

export type Confirmed = { kind: ConfirmKind; code?: string };

export async function confirm(token: string, ip: string): Promise<Confirmed> {
	const hit = localHit('portal-confirm', ip, CONFIRMS_PER_IP_MIN, 60_000);
	if (!hit.ok) throw new AppError('limited', `Too many attempts. Try again in ${hit.retryAfter} seconds.`, 429);
	if (token.length > 100) throw badLink();
	const live = and(
		eq(confirmations.tokenHash, sha256(token)),
		isNull(confirmations.usedAt),
		gt(confirmations.expiresAt, sql`now()`)
	);
	return db().transaction(async (tx) => {
		const [seen] = await tx.select().from(confirmations).where(live);
		if (!seen) throw badLink();
		if (seen.kind === 'move') await lockCustomerOf(tx, seen.licenceId);
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext('portal-lease'), hashtext(${seen.licenceId}))`);
		if (seen.kind === 'move') {
			const [c] = await tx.select().from(confirmations).where(live).for('update');
			if (!c) throw badLink();
			const movedId = await moveLicence(tx, c.licenceId, movedTo(c.detail).instance_id);
			const code = await newActivationCode(tx, movedId, null);
			await tx.update(confirmations).set({ usedAt: new Date() }).where(eq(confirmations.id, c.id));
			await record(tx, null, 'licence.confirmed', c.licenceId, { kind: c.kind, moved_to: movedId });
			return { kind: c.kind, code };
		}
		if (!seen.activationId) throw badLink();
		const [a] = await tx.select().from(activations).where(eq(activations.id, seen.activationId)).for('update');
		const [c] = await tx.select().from(confirmations).where(live).for('update');
		const [l] = await tx
			.select({ revokedAt: licences.revokedAt })
			.from(licences)
			.where(eq(licences.id, seen.licenceId));
		if (!c || l.revokedAt) throw badLink();
		const stale = () =>
			conflict('confirm_stale', 'The server changed since this email was sent. Ask your vendor for a new link.');
		if (!a || a.revokedAt) throw stale();
		if (c.kind === 'address') {
			if (a.pendingUrl !== c.detail) throw stale();
			await tx
				.update(activations)
				.set({ appUrl: c.detail, pendingUrl: null, rebindSince: null })
				.where(eq(activations.id, a.id));
		} else {
			if (!a.cloneUntil) throw stale();
			await tx.update(activations).set({ restoreConfirmedAt: new Date() }).where(eq(activations.id, a.id));
		}
		await tx.update(confirmations).set({ usedAt: new Date() }).where(eq(confirmations.id, c.id));
		await record(tx, null, 'licence.confirmed', c.licenceId, { activation: a.id, kind: c.kind });
		return { kind: c.kind };
	});
}
