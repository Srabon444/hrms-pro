import { afterAll, describe, expect, it } from 'vitest';
import { base32Decode, hotp, timeStep } from '../../src/lib/server/auth/totp';
import { closePortalPool, portalPool } from '../../src/lib/server/portal/db';
import { record } from '../../src/lib/server/portal/audit';
import {
	auditBroken,
	completeSetup,
	createStaff,
	MAX_FAILS,
	resetStaff,
	setStaffDisabled,
	setupView,
	signIn,
	signOut,
	staffSession,
	verifyCode
} from '../../src/lib/server/portal/staff';

const PASSWORD = 'portal-password-42';
const sql = () => portalPool().sql;
const code = (secret: string, ahead = 0) => hotp(base32Decode(secret), timeStep(new Date()) + ahead);
let n = 0;
const ip = () => `198.51.${Math.floor(++n / 250)}.${n % 250}`;
const email = () => `staff${++n}-${Date.now()}@vendor.test`;

async function ready(roles: ('admin' | 'issuer' | 'approver')[] = ['admin']) {
	const mail = email();
	const { id, token } = await createStaff({ email: mail.toUpperCase(), name: 'Staff', roles }, null);
	const { secret } = (await setupView(token))!;
	const used = code(secret);
	const done = await completeSetup(token, PASSWORD, used);
	return { id, email: mail, secret, used, session: done.token, recoveryCodes: done.recoveryCodes };
}

const unlock = (id: string) =>
	sql()`update staff set locked_until = null, failed_logins = 0, totp_last_step = null where id = ${id}`;

afterAll(async () => {
	await closePortalPool();
});

describe('staff setup', () => {
	it('needs a strong password and a valid code, then opens a session and burns the link', async () => {
		const mail = email();
		const { token } = await createStaff({ email: mail, name: 'New', roles: ['issuer'] }, null);
		const view = (await setupView(token))!;
		expect(view.email).toBe(mail);
		await expect(completeSetup(token, 'short', code(view.secret))).rejects.toThrow(/at least 10/);
		await expect(completeSetup(token, PASSWORD, '000000')).rejects.toThrow(/not valid/);
		const done = await completeSetup(token, PASSWORD, code(view.secret));
		expect(done.recoveryCodes).toHaveLength(10);
		expect(await staffSession(done.token)).toMatchObject({ email: mail, roles: ['issuer'] });
		expect(await setupView(token)).toBeNull();
		await expect(completeSetup(token, PASSWORD, code(view.secret))).rejects.toThrow(/expired/);
	});

	it('refuses an unknown role, a missing role and a duplicate email', async () => {
		await expect(createStaff({ email: email(), name: 'X', roles: ['root' as never] }, null)).rejects.toThrow(/valid/);
		await expect(createStaff({ email: email(), name: 'X', roles: [] }, null)).rejects.toThrow(/valid/);
		const mail = email();
		await createStaff({ email: mail, name: 'X', roles: ['issuer'] }, null);
		await expect(createStaff({ email: mail.toUpperCase(), name: 'Y', roles: ['issuer'] }, null)).rejects.toThrow(
			/already exists/
		);
	});

	it('expires a setup link after 24 hours', async () => {
		const { id, token } = await createStaff({ email: email(), name: 'Late', roles: ['issuer'] }, null);
		await sql()`update staff set setup_expires_at = now() - interval '1 minute' where id = ${id}`;
		expect(await setupView(token)).toBeNull();
	});
});

describe('staff sign in', () => {
	it('takes a password and then a code, never the same code twice, and a recovery code once', async () => {
		const s = await ready();
		await expect(signIn(s.email, 'wrong-password-1', ip())).rejects.toThrow(/Wrong email or password/);
		const pending = await signIn(s.email.toUpperCase(), PASSWORD, ip());
		expect(await staffSession(pending.token)).toBeNull();
		await expect(verifyCode(pending.token, s.used, ip())).rejects.toThrow(/not valid/);
		const full = await verifyCode(pending.token, code(s.secret, 1), ip());
		expect(await staffSession(full.token)).toMatchObject({ id: s.id });
		await expect(verifyCode(pending.token, code(s.secret, 1), ip())).rejects.toThrow(/expired/);
		const again = await signIn(s.email, PASSWORD, ip());
		expect(await verifyCode(again.token, s.recoveryCodes[0], ip())).toMatchObject({ token: expect.any(String) });
		const third = await signIn(s.email, PASSWORD, ip());
		await expect(verifyCode(third.token, s.recoveryCodes[0], ip())).rejects.toThrow(/not valid/);
		await signOut(full.token);
		expect(await staffSession(full.token)).toBeNull();
	});

	it('locks the account for 15 minutes after five wrong passwords or codes', async () => {
		const s = await ready();
		for (let i = 0; i < MAX_FAILS; i++) await expect(signIn(s.email, `wrong-password-${i}`, ip())).rejects.toThrow();
		await expect(signIn(s.email, PASSWORD, ip())).rejects.toThrow(/locked for 15 minutes/);
		await unlock(s.id);
		const pending = await signIn(s.email, PASSWORD, ip());
		for (let i = 0; i < MAX_FAILS - 1; i++)
			await expect(verifyCode(pending.token, '111111', ip())).rejects.toThrow(/not valid/);
		await expect(verifyCode(pending.token, '111111', ip())).rejects.toThrow(/not valid/);
		await expect(verifyCode(pending.token, code(s.secret, 1), ip())).rejects.toThrow(/expired/);
		await expect(signIn(s.email, PASSWORD, ip())).rejects.toThrow(/locked/);
		const locks = await sql()`select 1 from audit where action = 'staff.locked' and target = ${s.id}`;
		expect(locks.length).toBe(2);
	});

	it('counts parallel attempts, so a burst gets at most five guesses', async () => {
		const s = await ready();
		const words = await Promise.allSettled(
			Array.from({ length: 30 }, (_, i) => signIn(s.email, `wrong-password-${i}`, ip()))
		);
		expect(words.every((r) => r.status === 'rejected')).toBe(true);
		await expect(signIn(s.email, PASSWORD, ip())).rejects.toThrow(/locked/);
		await unlock(s.id);
		const pending = await signIn(s.email, PASSWORD, ip());
		const codes = await Promise.allSettled(Array.from({ length: 30 }, () => verifyCode(pending.token, '222222', ip())));
		const guessed = codes.filter((r) => r.status === 'rejected' && /not valid/.test(String(r.reason)));
		expect(guessed.length).toBeLessThanOrEqual(MAX_FAILS);
		await expect(signIn(s.email, PASSWORD, ip())).rejects.toThrow(/locked/);
	});

	it('answers a wrong password the same for a locked, an unknown and a known account', async () => {
		const s = await ready();
		await sql()`update staff set locked_until = now() + interval '15 minutes' where id = ${s.id}`;
		await expect(signIn(s.email, 'wrong-password-x', ip())).rejects.toThrow(/Wrong email or password/);
		await expect(signIn(email(), 'wrong-password-x', ip())).rejects.toThrow(/Wrong email or password/);
		await expect(signIn(s.email, PASSWORD, ip())).rejects.toThrow(/locked/);
	});

	it('limits sign-in attempts per address across accounts', async () => {
		const from = '192.0.2.77';
		for (let i = 0; i < 20; i++) await expect(signIn(email(), 'sprayed-password', from)).rejects.toThrow(/Wrong/);
		await expect(signIn(email(), 'sprayed-password', from)).rejects.toThrow(/Too many attempts/);
	});

	it('answers not found for a malformed staff id', async () => {
		const s = await ready();
		await expect(resetStaff('abc', s.id)).rejects.toThrow(/not found/);
		await expect(setStaffDisabled('abc', true, s.id)).rejects.toThrow(/not found/);
	});

	it('ends sessions on disable and reset, and keeps one admin', async () => {
		const a = await ready();
		const b = await ready(['issuer']);
		await expect(setStaffDisabled(a.id, true, a.id)).rejects.toThrow(/your own account/);
		await setStaffDisabled(b.id, true, a.id);
		expect(await staffSession(b.session)).toBeNull();
		await expect(signIn(b.email, PASSWORD, ip())).rejects.toThrow(/Wrong email or password/);
		await setStaffDisabled(b.id, false, a.id);
		const { token } = await resetStaff(b.id, a.id);
		await expect(signIn(b.email, PASSWORD, ip())).rejects.toThrow(/Wrong email or password/);
		expect(await setupView(token)).not.toBeNull();
		await sql()`update staff set disabled_at = now() where id <> ${a.id} and 'admin' = any(roles)`;
		const c = await ready(['issuer']);
		await sql()`update staff set roles = array['admin'] where id = ${c.id}`;
		await setStaffDisabled(a.id, true, c.id);
		await expect(setStaffDisabled(c.id, true, a.id)).rejects.toThrow(/at least one active admin/);
	});
});

describe('audit chain', () => {
	it('chains every row, refuses edits and finds a row changed behind its back', async () => {
		await portalPool().db.transaction((tx) => record(tx, null, 'test.one'));
		await Promise.all(
			Array.from({ length: 20 }, (_, i) => portalPool().db.transaction((tx) => record(tx, null, `test.burst.${i}`)))
		);
		expect(await auditBroken()).toBeNull();
		await expect(sql()`update audit set action = 'x'`).rejects.toThrow(/append only/);
		await expect(sql()`delete from audit`).rejects.toThrow(/append only/);
		await expect(sql()`truncate audit`).rejects.toThrow(/append only/);
		const [{ id, target }] = await sql()`select id::int, target from audit where id = (select max(id) - 5 from audit)`;
		const forge = (value: string) =>
			sql().begin(async (tx) => {
				await tx`alter table audit disable trigger audit_append_only`;
				await tx`update audit set target = ${value} where id = ${id}`;
				await tx`alter table audit enable trigger audit_append_only`;
			});
		await forge('forged');
		expect(await auditBroken()).toBe(id);
		await forge(target);
		expect(await auditBroken()).toBeNull();
	});
});
