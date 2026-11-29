import { randomBytes, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, isNotNull, isNull, lt, lte, or, sql, TransactionRollbackError } from 'drizzle-orm';
import { z } from 'zod';
import { decrypt, encrypt, randomToken, sha256 } from '../auth/crypto';
import { hashPassword, passwordProblem, verifyPassword } from '../auth/password';
import { base32Encode, matchTotp, newTotpSecret, otpauthUri } from '../auth/totp';
import { pgCode, UNIQUE_VIOLATION } from '../db/errors';
import { AppError } from '../errors';
import { localHit } from '../ratelimit';
import { auditBroken, record } from './audit';
import { portalConfig } from './config';
import { portalPool } from './db';
import { audit, STAFF_ROLES, staff, staffSessions, type StaffRole } from './schema';

export type Staff = { id: string; email: string; name: string; roles: StaffRole[] };
export type PortalTx = Parameters<Parameters<ReturnType<typeof portalPool>['db']['transaction']>[0]>[0];

const MINUTE = 60_000;
const SETUP_MS = 24 * 60 * MINUTE;
const PENDING_MS = 10 * MINUTE;
const SESSION_MS = 12 * 60 * MINUTE;
export const MAX_FAILS = 5;
const LOCK_MS = 15 * MINUTE;

const db = () => portalPool().db;
const ring = () => portalConfig().ring;
const later = (ms: number) => new Date(Date.now() + ms);
const sealed = (id: string, secret: string) => encrypt(secret, ring(), `staff:${id}`);
const opened = (id: string, blob: string) => decrypt(blob, ring(), `staff:${id}`);
const wrongSignIn = () => new AppError('wrong_sign_in', 'Wrong email or password.', 400);

const notFound = () => new AppError('staff_not_found', 'Staff member not found.', 404);
const knownId = (id: string) => {
	if (!z.uuid().safeParse(id).success) throw notFound();
	return id;
};
const SIGN_IN_PER_IP_MIN = 20;
const ipLimit = (ip: string) => {
	const r = localHit('portal-sign-in', ip, SIGN_IN_PER_IP_MIN, MINUTE);
	if (!r.ok) throw new AppError('limited', `Too many attempts. Try again in ${r.retryAfter} seconds.`, 429);
};

const staffInput = z.object({
	email: z
		.email()
		.max(200)
		.transform((e) => e.trim().toLowerCase()),
	name: z.string().trim().min(1).max(100),
	roles: z.array(z.enum(STAFF_ROLES)).min(1).max(STAFF_ROLES.length)
});

const setupFields = () => {
	const token = randomToken();
	return { token, setupTokenHash: sha256(token), setupExpiresAt: later(SETUP_MS) };
};

export async function createStaff(input: z.input<typeof staffInput>, actorId: string | null) {
	const parsed = staffInput.safeParse(input);
	if (!parsed.success) throw new AppError('invalid_staff', 'Enter a valid email, a name and at least one role.');
	const { email, name, roles } = parsed.data;
	const id = randomUUID();
	const { token, ...setup } = setupFields();
	try {
		await db().transaction(async (tx) => {
			await tx
				.insert(staff)
				.values({ id, email, name, roles: [...new Set(roles)], totpSecretEnc: sealed(id, newTotpSecret()), ...setup });
			await record(tx, actorId, 'staff.create', id, { email, roles });
		});
	} catch (err) {
		if (pgCode(err) === UNIQUE_VIOLATION)
			throw new AppError('staff_exists', 'A staff member with this email already exists.', 409);
		throw err;
	}
	return { id, token };
}

export async function resetStaff(id: string, actorId: string) {
	knownId(id);
	const { token, ...setup } = setupFields();
	await db().transaction(async (tx) => {
		const [row] = await tx
			.update(staff)
			.set({
				passwordHash: null,
				totpSecretEnc: sealed(id, newTotpSecret()),
				totpLastStep: null,
				recoveryCodes: [],
				failedLogins: 0,
				lockedUntil: null,
				...setup
			})
			.where(eq(staff.id, id))
			.returning({ id: staff.id });
		if (!row) throw notFound();
		await tx.delete(staffSessions).where(eq(staffSessions.staffId, id));
		await record(tx, actorId, 'staff.reset', id);
	});
	return { token };
}

export async function setStaffDisabled(id: string, disabled: boolean, actorId: string) {
	knownId(id);
	if (disabled && id === actorId) throw new AppError('self_disable', 'You cannot disable your own account.', 409);
	await db().transaction(async (tx) => {
		const admins = await tx
			.select({ id: staff.id })
			.from(staff)
			.where(and(isNull(staff.disabledAt), sql`'admin' = any(${staff.roles})`))
			.orderBy(staff.id)
			.for('update');
		const [target] = await tx.select({ roles: staff.roles }).from(staff).where(eq(staff.id, id)).for('update');
		if (!target) throw notFound();
		if (disabled && target.roles.includes('admin') && !admins.some((a) => a.id !== id))
			throw new AppError('last_admin', 'Keep at least one active admin.', 409);
		await tx
			.update(staff)
			.set(disabled ? { disabledAt: new Date(), setupTokenHash: null, setupExpiresAt: null } : { disabledAt: null })
			.where(eq(staff.id, id));
		if (disabled) await tx.delete(staffSessions).where(eq(staffSessions.staffId, id));
		await record(tx, actorId, disabled ? 'staff.disable' : 'staff.enable', id);
	});
}

const openSetup = (tx: PortalTx, token: string) =>
	tx
		.select()
		.from(staff)
		.where(and(eq(staff.setupTokenHash, sha256(token)), gt(staff.setupExpiresAt, new Date()), isNull(staff.disabledAt)))
		.for('update');

export async function setupView(token: string) {
	const [row] = await db().transaction((tx) => openSetup(tx, token));
	if (!row) return null;
	const secret = opened(row.id, row.totpSecretEnc);
	return { email: row.email, secret, uri: otpauthUri(secret, row.email, 'HRMS licence portal') };
}

const newSession = async (tx: PortalTx, staffId: string, verified: boolean) => {
	const token = randomToken();
	const expiresAt = later(verified ? SESSION_MS : PENDING_MS);
	await tx
		.delete(staffSessions)
		.where(and(eq(staffSessions.staffId, staffId), lt(staffSessions.expiresAt, new Date())));
	await tx
		.insert(staffSessions)
		.values({ tokenHash: sha256(token), staffId, verifiedAt: verified ? new Date() : null, expiresAt });
	return { token, expiresAt };
};

const formatCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}-${c.slice(12)}`;

const setupExpired = () =>
	new AppError('setup_expired', 'This setup link has expired. Ask an admin for a new one.', 410);

export async function completeSetup(token: string, password: string, code: string) {
	const [first] = await db().transaction((tx) => openSetup(tx, token));
	if (!first) throw setupExpired();
	const problem = passwordProblem(password, first.email);
	if (problem) throw new AppError('weak_password', problem);
	const passwordHash = await hashPassword(password);
	return db().transaction(async (tx) => {
		const [row] = await openSetup(tx, token);
		if (!row) throw setupExpired();
		const step = matchTotp(opened(row.id, row.totpSecretEnc), code.trim(), new Date());
		if (step === null) throw new AppError('wrong_code', 'That code is not valid.');
		const codes = Array.from({ length: 10 }, () => base32Encode(randomBytes(10)).toLowerCase());
		await tx
			.update(staff)
			.set({
				passwordHash,
				totpLastStep: step,
				recoveryCodes: codes.map((c) => sha256(c)),
				setupTokenHash: null,
				setupExpiresAt: null,
				failedLogins: 0,
				lockedUntil: null
			})
			.where(eq(staff.id, row.id));
		await record(tx, row.id, 'staff.setup', row.id);
		return { ...(await newSession(tx, row.id, true)), recoveryCodes: codes.map(formatCode) };
	});
}

const notLocked = () => or(isNull(staff.lockedUntil), lte(staff.lockedUntil, sql`now()`));

async function lock(id: string): Promise<void> {
	await db().transaction(async (tx) => {
		const [row] = await tx
			.update(staff)
			.set({ lockedUntil: sql`now() + make_interval(secs => ${LOCK_MS / 1000})`, failedLogins: 0 })
			.where(and(eq(staff.id, id), notLocked()))
			.returning({ id: staff.id });
		await tx.delete(staffSessions).where(and(eq(staffSessions.staffId, id), isNull(staffSessions.verifiedAt)));
		if (row) await record(tx, id, 'staff.locked', id);
	});
}

async function reserve(id: string): Promise<number | null> {
	const [row] = await db()
		.update(staff)
		.set({ failedLogins: sql`${staff.failedLogins} + 1` })
		.where(and(eq(staff.id, id), notLocked()))
		.returning({ n: staff.failedLogins });
	if (row && row.n <= MAX_FAILS) return row.n;
	if (row) await lock(id);
	return null;
}

const failed = async (id: string, n: number) => {
	if (n >= MAX_FAILS) await lock(id);
};

const lockedError = () =>
	new AppError('locked', 'Too many failed attempts. This account is locked for 15 minutes.', 429);

export async function signIn(email: string, password: string, ip: string) {
	ipLimit(ip);
	const [row] = await db().select().from(staff).where(eq(staff.email, email.trim().toLowerCase()));
	if (!row || row.disabledAt || !row.passwordHash) {
		await verifyPassword(null, password);
		throw wrongSignIn();
	}
	const n = await reserve(row.id);
	const ok = await verifyPassword(row.passwordHash, password);
	if (n === null) throw ok ? lockedError() : wrongSignIn();
	if (!ok) {
		await failed(row.id, n);
		throw wrongSignIn();
	}
	return db().transaction(async (tx) => {
		await tx
			.update(staff)
			.set({ failedLogins: sql`greatest(${staff.failedLogins} - 1, 0)` })
			.where(eq(staff.id, row.id));
		return newSession(tx, row.id, false);
	});
}

const normaliseRecovery = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '');

export async function verifyCode(pendingToken: string | undefined, code: string, ip: string) {
	ipLimit(ip);
	const expired = new AppError('sign_in_expired', 'That sign-in step expired. Please sign in again.', 410);
	if (!pendingToken) throw expired;
	const [row] = await db()
		.select({ id: staff.id, secret: staff.totpSecretEnc })
		.from(staffSessions)
		.innerJoin(staff, eq(staff.id, staffSessions.staffId))
		.where(
			and(
				eq(staffSessions.tokenHash, sha256(pendingToken)),
				isNull(staffSessions.verifiedAt),
				gt(staffSessions.expiresAt, new Date()),
				isNull(staff.disabledAt),
				isNotNull(staff.passwordHash)
			)
		);
	if (!row) throw expired;
	const n = await reserve(row.id);
	if (n === null) throw lockedError();
	const step = matchTotp(opened(row.id, row.secret), code.trim(), new Date());
	const recovery = normaliseRecovery(code);
	const ok = await db()
		.transaction(async (tx) => {
			const [live] = await tx
				.delete(staffSessions)
				.where(and(eq(staffSessions.tokenHash, sha256(pendingToken)), isNull(staffSessions.verifiedAt)))
				.returning({ id: staffSessions.staffId });
			if (!live) throw expired;
			const claimed =
				step !== null
					? await tx
							.update(staff)
							.set({ totpLastStep: step })
							.where(and(eq(staff.id, row.id), sql`coalesce(${staff.totpLastStep}, -1) < ${step}`))
							.returning({ id: staff.id })
					: recovery.length === 16
						? await tx
								.update(staff)
								.set({ recoveryCodes: sql`${staff.recoveryCodes} - ${sha256(recovery)}::text` })
								.where(
									and(eq(staff.id, row.id), sql`${staff.recoveryCodes} @> jsonb_build_array(${sha256(recovery)}::text)`)
								)
								.returning({ id: staff.id })
						: [];
			if (!claimed.length) tx.rollback();
			await tx.update(staff).set({ failedLogins: 0 }).where(eq(staff.id, row.id));
			await record(tx, row.id, 'staff.sign_in', row.id, { recovery: step === null });
			return newSession(tx, row.id, true);
		})
		.catch((err) => (err instanceof TransactionRollbackError ? null : Promise.reject(err)));
	if (ok) return ok;
	await failed(row.id, n);
	throw new AppError('wrong_code', 'That code is not valid.');
}

export async function staffSession(token: string | undefined): Promise<Staff | null> {
	if (!token) return null;
	const [row] = await db()
		.select({ id: staff.id, email: staff.email, name: staff.name, roles: staff.roles })
		.from(staffSessions)
		.innerJoin(staff, eq(staff.id, staffSessions.staffId))
		.where(
			and(
				eq(staffSessions.tokenHash, sha256(token)),
				isNotNull(staffSessions.verifiedAt),
				gt(staffSessions.expiresAt, new Date()),
				isNull(staff.disabledAt),
				isNotNull(staff.passwordHash)
			)
		);
	return row ?? null;
}

export async function signOut(token: string | undefined): Promise<void> {
	if (token)
		await db()
			.delete(staffSessions)
			.where(eq(staffSessions.tokenHash, sha256(token)));
}

export const listStaff = () =>
	db()
		.select({
			id: staff.id,
			email: staff.email,
			name: staff.name,
			roles: staff.roles,
			disabledAt: staff.disabledAt,
			lockedUntil: staff.lockedUntil,
			pending: sql<boolean>`${staff.passwordHash} is null`
		})
		.from(staff)
		.orderBy(asc(staff.email));

export const listAudit = (limit = 200) =>
	db()
		.select({ id: audit.id, at: audit.at, action: audit.action, target: audit.target, email: staff.email })
		.from(audit)
		.leftJoin(staff, eq(staff.id, audit.staffId))
		.orderBy(desc(audit.id))
		.limit(limit);

export { auditBroken };
