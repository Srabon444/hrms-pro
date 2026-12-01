import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '../../src/lib/server/auth/crypto';
import { instanceIdOf, requestCode } from '../../src/lib/server/instance';
import { readLicence } from '../../src/lib/server/licence';
import { closePortalPool, portalPool } from '../../src/lib/server/portal/db';
import {
	approveVersion,
	createCustomer,
	defaultTerms,
	downloadLicence,
	issueLicence,
	licenceDetail,
	rejectVersion,
	reviseLicence,
	revokeLicence,
	SIGNS_PER_HOUR,
	type Terms
} from '../../src/lib/server/portal/licences';
import { createStaff, type Staff } from '../../src/lib/server/portal/staff';
import type { StaffRole } from '../../src/lib/server/portal/schema';
import { RELEASED_ON } from '../../src/lib/version';

const sql = () => portalPool().sql;
let n = 0;

async function person(...roles: StaffRole[]): Promise<Staff> {
	const email = `lic${++n}-${Date.now()}@vendor.test`;
	const { id } = await createStaff({ email, name: `Staff ${n}`, roles }, null);
	return { id, email, name: `Staff ${n}`, roles };
}

function install(seats = 5) {
	const pub = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
	const id = instanceIdOf(pub);
	return { id, code: requestCode(id, pub, { tenants: 1, seats }) };
}

const customer = async (by: Staff) => createCustomer({ name: `Customer ${randomUUID()}`, contact: '' }, by);
const terms = (over: Partial<Terms> = {}): Terms => ({ ...defaultTerms(), mode: 'online', ...over });

async function issue(by: Staff, over: Partial<Terms> = {}, extra: { customerId?: string; code?: string } = {}) {
	const target = install();
	return issueLicence(
		{
			customerId: extra.customerId ?? (await customer(by)),
			requestCode: extra.code ?? target.code,
			scope: 'instance',
			tenantId: '',
			terms: terms(over)
		},
		by
	);
}

afterEach(() => vi.restoreAllMocks());
afterAll(() => closePortalPool());

describe('issuing licences', () => {
	it('signs an online subscription at once and lets staff download it, audited', async () => {
		const issuer = await person('issuer');
		const target = install();
		const done = await issueLicence(
			{ customerId: await customer(issuer), requestCode: target.code, scope: 'instance', tenantId: '', terms: terms() },
			issuer
		);
		expect(done).toMatchObject({ version: 1, status: 'signed' });
		const doc = await downloadLicence(done.licenceId, 1, issuer);
		const licence = readLicence(doc);
		expect(licence).toMatchObject({
			id: done.licenceId,
			version: 1,
			instance_id: target.id,
			mode: 'online',
			seats: 50
		});
		expect(Math.abs(Date.parse(licence.issued_at) - Date.now())).toBeLessThan(10_000);
		const rows = await sql()`select action, meta from audit where target = ${done.licenceId} order by id`;
		expect(rows.map((r) => r.action)).toEqual(['licence.request', 'licence.sign', 'licence.download']);
		expect(rows[1].meta).toMatchObject({ version: 1, hash: sha256(doc), kids: ['t1'] });
	});

	it('needs a second person for offline, perpetual, more than 500 seats and a clock reset', async () => {
		const issuer = await person('issuer');
		const approver = await person('approver');
		const both = await person('issuer', 'approver');
		for (const over of [
			{ mode: 'offline' },
			{ kind: 'perpetual', expiresOn: '', updatesUntil: '2099-01-01' },
			{ seats: 501 }
		] as Partial<Terms>[]) {
			const done = await issue(issuer, over);
			expect(done.status, JSON.stringify(over)).toBe('pending');
			await expect(downloadLicence(done.licenceId, 1, issuer)).rejects.toThrow(/not found/);
		}
		const own = await issue(both, { mode: 'offline' });
		await expect(approveVersion(own.licenceId, 1, both)).rejects.toThrow(/other than the requester/);
		await expect(approveVersion(own.licenceId, 1, issuer)).rejects.toThrow(/Only approvers/);
		await approveVersion(own.licenceId, 1, approver);
		await expect(approveVersion(own.licenceId, 1, approver)).rejects.toThrow(/no longer waiting/);
		const detail = await licenceDetail(own.licenceId);
		expect(detail.versions[0]).toMatchObject({ status: 'signed', requester: both.name, decider: approver.name });
		expect(readLicence(await downloadLicence(own.licenceId, 1, issuer)).mode).toBe('offline');

		const reset = await reviseLicence(own.licenceId, { requestCode: '', terms: terms({ clockReset: true }) }, issuer);
		expect(reset).toMatchObject({ version: 2, status: 'pending' });
		await approveVersion(own.licenceId, 2, both);
		const v2 = readLicence(await downloadLicence(own.licenceId, 2, issuer));
		expect(v2.clock_reset_at).toBe(v2.issued_at);
	});

	it('lets only one of two approvers sign the same request', async () => {
		const issuer = await person('issuer');
		const [a, b] = [await person('approver'), await person('approver')];
		const { licenceId } = await issue(issuer, { mode: 'offline' });
		const results = await Promise.allSettled([approveVersion(licenceId, 1, a), approveVersion(licenceId, 1, b)]);
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
		const [{ count }] =
			await sql()`select count(*)::int from audit where target = ${licenceId} and action = 'licence.sign'`;
		expect(count).toBe(1);
	});

	it('checks roles, inputs, request codes and the customer on the server', async () => {
		const issuer = await person('issuer');
		const approver = await person('approver');
		const admin = await person('admin');
		await expect(issue(approver, {}, { customerId: await customer(issuer) })).rejects.toThrow(/Only issuers can issue/);
		await expect(createCustomer({ name: 'X', contact: '' }, admin)).rejects.toThrow(/Only issuers/);
		const customerId = await customer(issuer);
		await expect(
			createCustomer({ name: (await licenceCustomerName(customerId)).toUpperCase(), contact: '' }, issuer)
		).rejects.toThrow(/already exists/);
		await expect(issue(issuer, {}, { code: 'HRMSR1.e30' })).rejects.toThrow(/not a licence request code/);
		await expect(issue(issuer, {}, { customerId: randomUUID() })).rejects.toThrow(/Customer not found/);
		await expect(issue(issuer, { seats: -1 })).rejects.toThrow(/Check the licence terms/);
		await expect(issue(issuer, { suites: ['payroll', 'nope'] as never })).rejects.toThrow(/Check the licence terms/);
		await expect(issue(issuer, { modules: ['nope'] as never })).rejects.toThrow(/Check the licence terms/);
		await expect(issue(issuer, { mode: 'offline', expiresOn: '2099-01-01' })).rejects.toThrow(/at most 12 months/);
		await expect(issue(issuer, { expiresOn: '' })).rejects.toThrow(/only online perpetual/);
		await expect(
			issueLicence({ customerId, requestCode: install().code, scope: 'tenant', tenantId: '', terms: terms() }, issuer)
		).rejects.toThrow(/organisation id/);
		await expect(issue(issuer, { kind: 'perpetual', expiresOn: '', updatesUntil: '2000-01-01' })).rejects.toThrow(
			new RegExp(`release from ${RELEASED_ON}`)
		);
		const [{ count }] = await sql()`select count(*)::int from licences where customer_id = ${customerId}`;
		expect(count).toBe(0);
	});

	it('refuses a blank number, an expired licence and a second live licence for one install', async () => {
		const issuer = await person('issuer');
		for (const field of ['seats', 'maxTenants', 'graceDays', 'leaseDays'])
			await expect(issue(issuer, { [field]: '' }), field).rejects.toThrow(/Check the licence terms/);
		await expect(issue(issuer, { startsOn: '2020-01-01', expiresOn: '2020-12-31' })).rejects.toThrow(
			/already be expired/
		);
		const target = install();
		const customerId = await customer(issuer);
		const first = await issue(issuer, {}, { customerId, code: target.code });
		await expect(issue(issuer, {}, { customerId, code: target.code })).rejects.toThrow(/already has a licence/);
		await revokeLicence(first.licenceId, issuer);
		expect((await issue(issuer, {}, { customerId, code: target.code })).status).toBe('signed');
	});

	it('answers not found for a version that is not a whole number in range', async () => {
		const issuer = await person('issuer');
		const approver = await person('approver');
		const { licenceId } = await issue(issuer, { mode: 'offline' });
		for (const v of [Number.NaN, 1.5, 0, 99_999_999_999]) {
			await expect(approveVersion(licenceId, v, approver), String(v)).rejects.toThrow(/Licence not found/);
			await expect(rejectVersion(licenceId, v, approver), String(v)).rejects.toThrow(/Licence not found/);
			await expect(downloadLicence(licenceId, v, approver), String(v)).rejects.toThrow(/Licence not found/);
		}
	});

	it('caps a sandbox at the production seats and needs production first', async () => {
		const issuer = await person('issuer');
		const customerId = await customer(issuer);
		await expect(issue(issuer, { kind: 'sandbox' }, { customerId })).rejects.toThrow(/production licence/);
		await issue(issuer, { seats: 40 }, { customerId });
		await expect(issue(issuer, { kind: 'sandbox', seats: 41 }, { customerId })).rejects.toThrow(/at most 40 seats/);
		expect(await issue(issuer, { kind: 'sandbox', seats: 40 }, { customerId })).toMatchObject({ status: 'signed' });
	});

	it('caps a sandbox by the current production version, not trials or older versions, and rechecks at approval', async () => {
		const issuer = await person('issuer');
		const approver = await person('approver');
		const customerId = await customer(issuer);
		await issue(issuer, { kind: 'trial', seats: 400 }, { customerId });
		await expect(issue(issuer, { kind: 'sandbox', seats: 10 }, { customerId })).rejects.toThrow(/production licence/);
		const prod = await issue(issuer, { seats: 400 }, { customerId });
		await reviseLicence(prod.licenceId, { requestCode: '', terms: terms({ seats: 10 }) }, issuer);
		await expect(issue(issuer, { kind: 'sandbox', seats: 300 }, { customerId })).rejects.toThrow(/at most 10 seats/);
		const sandbox = await issue(issuer, { kind: 'sandbox', seats: 10, mode: 'offline' }, { customerId });
		expect(sandbox.status).toBe('pending');
		await revokeLicence(prod.licenceId, issuer);
		await expect(approveVersion(sandbox.licenceId, 1, approver)).rejects.toThrow(/production licence/);
	});
});

async function licenceCustomerName(id: string) {
	const [row] = await sql()`select name from customers where id = ${id}`;
	return row.name as string;
}

describe('changing licences', () => {
	it('renews with a higher version bound to the same install, one pending at a time', async () => {
		const issuer = await person('issuer');
		const { licenceId } = await issue(issuer);
		const renewed = await reviseLicence(licenceId, { requestCode: '', terms: terms({ seats: 80 }) }, issuer);
		expect(renewed).toMatchObject({ version: 2, status: 'signed' });
		const [v1, v2] = [1, 2].map(async (v) => readLicence(await downloadLicence(licenceId, v, issuer)));
		expect((await v2).seats).toBe(80);
		expect((await v2).instance_id).toBe((await v1).instance_id);
		await expect(reviseLicence(licenceId, { requestCode: install().code, terms: terms() }, issuer)).rejects.toThrow(
			/another install/
		);
		await reviseLicence(licenceId, { requestCode: '', terms: terms({ mode: 'offline' }) }, issuer);
		await expect(
			reviseLicence(licenceId, { requestCode: '', terms: terms({ mode: 'offline' }) }, issuer)
		).rejects.toThrow(/already has a version waiting/);
		await rejectVersion(licenceId, 3, issuer);
		expect((await reviseLicence(licenceId, { requestCode: '', terms: terms() }, issuer)).version).toBe(4);
	});

	it('revokes: pending versions end, downloads and changes stop, and the database refuses edits', async () => {
		const issuer = await person('issuer');
		const approver = await person('approver');
		const { licenceId } = await issue(issuer);
		await reviseLicence(licenceId, { requestCode: '', terms: terms({ mode: 'offline' }) }, issuer);
		await revokeLicence(licenceId, approver);
		await expect(downloadLicence(licenceId, 1, issuer)).rejects.toThrow(/revoked/);
		await expect(approveVersion(licenceId, 2, approver)).rejects.toThrow(/revoked/);
		await expect(reviseLicence(licenceId, { requestCode: '', terms: terms() }, issuer)).rejects.toThrow(/revoked/);
		await expect(revokeLicence(licenceId, issuer)).rejects.toThrow(/revoked/);
		expect((await licenceDetail(licenceId)).versions.map((v) => v.status)).toEqual(['rejected', 'signed']);
		await expect(sql()`update licences set revoked_at = null where id = ${licenceId}`).rejects.toThrow(/stay revoked/);
		await expect(sql()`delete from licences where id = ${licenceId}`).rejects.toThrow(/stay revoked/);
		await expect(
			sql()`update licence_versions set document = 'x' where licence_id = ${licenceId} and version = 1`
		).rejects.toThrow(/cannot change/);
		await expect(sql()`delete from licence_versions where licence_id = ${licenceId}`).rejects.toThrow(/cannot change/);
		await expect(sql()`truncate licence_versions`).rejects.toThrow(/cannot change/);
		await expect(
			sql()`truncate licences, licence_versions, activations, activation_tokens, heartbeats, confirmations`
		).rejects.toThrow(/cannot change|stay revoked/);
		await expect(downloadLicence('not-a-uuid', 1, issuer)).rejects.toThrow(/not found/);
		await expect(licenceDetail('not-a-uuid')).rejects.toThrow(/not found/);
	});
});

describe('signing guards', () => {
	it('refuses to sign when the portal clock is more than a minute off the database clock', async () => {
		const issuer = await person('issuer');
		const real = Date.now;
		vi.spyOn(Date, 'now').mockImplementation(() => real() + 120_000);
		await expect(issue(issuer)).rejects.toThrow(/clock is 120 seconds away/);
		vi.restoreAllMocks();
		const [{ count }] = await sql()`select count(*)::int from licence_versions where requested_by = ${issuer.id}`;
		expect(count).toBe(0);
	});

	it(`lets one person sign at most ${SIGNS_PER_HOUR} licences an hour`, async () => {
		const issuer = await person('issuer');
		const { licenceId } = await issue(issuer);
		await sql()`
			insert into licence_versions (licence_id, version, status, payload, needs_approval, document, document_hash, requested_by, decided_by, decided_at)
			select ${licenceId}, g + 1, 'signed', (select payload from licence_versions where licence_id = ${licenceId} and version = 1), false, 'x', 'x', ${issuer.id}, ${issuer.id}, now()
			from generate_series(1, ${SIGNS_PER_HOUR - 2}) g`;
		expect((await issue(issuer)).status).toBe('signed');
		await expect(issue(issuer)).rejects.toThrow(new RegExp(`at most ${SIGNS_PER_HOUR} licences an hour`));
		const other = await person('issuer');
		expect((await issue(other)).status).toBe('signed');
	});
});
