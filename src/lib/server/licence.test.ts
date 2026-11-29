import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signTest, testLicence } from '../../../tests/licence';
import { TEST_SIGNERS } from '../../../tests/licence-test-preload.mjs';
import { RELEASED_ON } from '../version';
import { evaluate, licenceNotice, readLicence, signLicence, type Licence } from './licence';
import { licenceKeys } from './licence-keys';

const INSTANCE = 'A'.repeat(43);
const TENANT = '00000000-0000-4000-8000-000000000001';
const DAY = 86_400_000;
const NOW = Date.parse('2027-01-01T00:00:00Z');
const at = (days: number) => new Date(NOW + days * DAY).toISOString();
const lic = (over: Partial<Licence> = {}) =>
	testLicence(INSTANCE, { issued_at: at(-10), starts_at: at(-10), expires_at: at(100), max_tenants: 1, ...over });
const tenantLic = (over: Partial<Licence> = {}) => {
	const { max_tenants: _m, host: _h, ...rest } = lic({ scope: 'tenant', tenant_id: TENANT, ...over });
	return rest as Licence;
};
const run = (docs: Licence[], now = NOW, rank: number | null = 1) =>
	evaluate({ docs, instanceId: INSTANCE, tenantId: TENANT, rank, now });
const flip = (doc: string, i: number) => doc.slice(0, i) + (doc[i] === 'A' ? 'B' : 'A') + doc.slice(i + 1);

describe('licence documents', () => {
	it('reads back what it signs and refuses any changed byte', () => {
		const payload = lic();
		const doc = signTest(payload);
		expect(readLicence(`  ${doc}\n`)).toEqual(payload);
		const [, body, sig] = doc.split('.');
		expect(() => readLicence(flip(doc, 10))).toThrow(/signature is not valid|not a licence/);
		expect(() => readLicence(`HRMSL1.${flip(body, 5)}.${sig}`)).toThrow('signature is not valid');
		expect(() => readLicence(`HRMSL1.${body}.${flip(sig, 8)}`)).toThrow('signature is not valid');
		expect(() => readLicence(doc.replace('HRMSL1', 'HRMSE1'))).toThrow('not a licence');
		expect(() => readLicence(`${doc}.t1:x.t1:y`)).toThrow('not a licence');
		for (const junk of ['==', '***', 'é', ':x', 'A'])
			expect(() => readLicence(`${doc}${junk}`)).toThrow(/signature is not valid|not a licence/);
		expect(() => readLicence(`HRMSL1.${body}=.${sig}`)).toThrow('not a licence');
		expect(() => readLicence(`HRMSL1.${'A'.repeat(17_000)}.t1:x`)).toThrow('too large');
	});

	it('trusts only licence-class keys it knows, and accepts any one valid signature of two', () => {
		const payload = lic();
		const stranger = generateKeyPairSync('ed25519').privateKey;
		expect(() => readLicence(signLicence(payload, [{ kid: 't1', key: stranger }]))).toThrow('signature is not valid');
		expect(() => readLicence(signLicence(payload, [{ kid: 'zz', key: TEST_SIGNERS.licence.key }]))).toThrow(
			'signature is not valid'
		);
		expect(() => readLicence(signLicence(payload, [{ kid: 'te1', key: TEST_SIGNERS.lease.key }]))).toThrow(
			'signature is not valid'
		);
		expect(() => readLicence(signLicence(payload, [{ kid: 'p1', key: TEST_SIGNERS.licence.key }]))).toThrow(
			'signature is not valid'
		);
		expect(readLicence(signLicence(payload, [{ kid: 'p1', key: stranger }, TEST_SIGNERS.licence])).id).toBe(payload.id);
		expect(licenceKeys().get('p1')?.class).toBe('licence');
		expect(licenceKeys().get('e1')?.class).toBe('lease');
	});

	it('refuses unknown fields and inconsistent payloads even when signed', () => {
		const sneak = (patch: Record<string, unknown>) => {
			const body = Buffer.from(JSON.stringify({ ...lic(), ...patch })).toString('base64url');
			return `HRMSL1.${body}.t1:${sign(null, Buffer.from(`HRMSL1.${body}`), TEST_SIGNERS.licence.key).toString('base64url')}`;
		};
		expect(() => readLicence(sneak({ unlimited: true }))).toThrow('licence is not valid');
		expect(() => readLicence(sneak({ scope: 'tenant' }))).toThrow('tenant_id');
		expect(() => readLicence(sneak({ expires_at: at(400) }))).toThrow('12 months');
		expect(() => readLicence(sneak({ expires_at: null }))).toThrow('no expiry');
		expect(() => readLicence(sneak({ kind: 'perpetual' }))).toThrow('updates_until');
		expect(() => readLicence(sneak({ seats: -1 }))).toThrow('licence is not valid');
		expect(() => readLicence(sneak({ version: 3_000_000_000 }))).toThrow('licence is not valid');
		expect(() => readLicence(sneak({ instance_id: ' '.repeat(43) }))).toThrow('licence is not valid');
		expect(() => readLicence(sneak({ expires_at: at(-20) }))).toThrow('after starts_at');
	});
});

describe('release date', () => {
	it('is a real day that is not in the future', () => {
		expect(RELEASED_ON).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(new Date(`${RELEASED_ON}T00:00:00Z`).toISOString().slice(0, 10)).toBe(RELEASED_ON);
		expect(RELEASED_ON <= new Date(Date.now() + DAY).toISOString().slice(0, 10)).toBe(true);
	});
});

describe('licence state', () => {
	it('is active inside the window, grace after expiry, restricted after grace', () => {
		expect(run([lic()])).toMatchObject({ state: 'active', reasons: [] });
		const grace = run([lic({ expires_at: at(-3) })]);
		expect(grace).toMatchObject({ state: 'grace', reasons: ['expired'] });
		expect(grace.graceUntil?.toISOString()).toBe(at(11));
		expect(run([lic({ expires_at: at(-15) })])).toMatchObject({ state: 'restricted', reasons: ['expired'] });
		expect(run([lic({ grace_days: 0, expires_at: at(-1) })]).state).toBe('restricted');
	});

	it('restricts before the start, for online licences until L3, and for builds past the updates period', () => {
		expect(run([lic({ starts_at: at(5) })]).reasons).toEqual(['not_started']);
		expect(run([lic({ starts_at: at(2) })]).state).toBe('active');
		expect(run([lic({ mode: 'online' })]).reasons).toEqual(['not_activated']);
		const perpetual = (updates_until: string) => lic({ kind: 'perpetual', updates_until });
		expect(run([perpetual('2026-01-01')]).reasons).toEqual(['updates']);
		expect(run([perpetual(RELEASED_ON)]).state).toBe('active');
	});

	it('restricts when the clock is more than 72 hours behind the newest issue time of its own licences', () => {
		const docs = [lic({ issued_at: at(-1), starts_at: at(-1) })];
		expect(run(docs, NOW - 2 * DAY).state).toBe('active');
		expect(run(docs, NOW - 5 * DAY).reasons).toEqual(['clock']);
		const neighbour = tenantLic({ tenant_id: '00000000-0000-4000-8000-000000000002', issued_at: at(10) });
		expect(run([lic({ host: true }), tenantLic(), neighbour]).state).toBe('active');
	});

	it('restricts when the clock is more than 72 hours behind the stored clock floor and names the floor', () => {
		const e = (clockFloor: number, now = NOW) =>
			evaluate({ docs: [lic()], instanceId: INSTANCE, tenantId: TENANT, rank: 1, now, clockFloor });
		expect(e(NOW + 2 * DAY).state).toBe('active');
		const behind = e(NOW + 4 * DAY);
		expect(behind.reasons).toEqual(['clock']);
		expect(behind.floor?.toISOString()).toBe(at(4));
		expect(licenceNotice(behind)).toContain(`earlier than the licence allows (${at(4)})`);
	});

	it('gives seats over the licence 14 days of grace, then keeps only the notice', () => {
		const e = (since: number, docs = [lic()]) =>
			evaluate({ docs, instanceId: INSTANCE, tenantId: TENANT, rank: 1, now: NOW, seatsOverSince: new Date(since) });
		const fresh = e(NOW - 2 * DAY);
		expect(fresh).toMatchObject({ state: 'grace', reasons: ['seats'] });
		expect(fresh.graceUntil?.toISOString()).toBe(at(12));
		const old = e(NOW - 20 * DAY);
		expect(old).toMatchObject({ state: 'active', reasons: ['seats'] });
		expect(licenceNotice(old)).toContain('More people are active than the licence covers');
		expect(e(NOW - 2 * DAY, [lic({ expires_at: at(-20) })])).toMatchObject({
			state: 'restricted',
			reasons: ['expired']
		});
	});

	it('uses the highest started version and ignores other instances', () => {
		const v1 = lic({ version: 1, seats: 10 });
		const v2 = { ...v1, version: 2, seats: 20 };
		expect(run([v1, v2]).licence?.seats).toBe(20);
		expect(run([{ ...v2, starts_at: at(30) }, v1]).licence?.seats).toBe(10);
		expect(run([lic({ instance_id: 'B'.repeat(43) })]).reasons).toEqual(['no_licence']);
		expect(run([]).reasons).toEqual(['no_licence']);
	});

	it('caps self-hosted organisations by rank and needs a tenant licence on a host', () => {
		expect(run([lic({ max_tenants: 2 })], NOW, 2).state).toBe('active');
		expect(run([lic({ max_tenants: 2 })], NOW, 3).reasons).toEqual(['tenant_cap']);
		expect(run([lic()], NOW, null).state).toBe('active');
		const host = lic({ host: true, expires_at: at(-2) });
		expect(run([host])).toMatchObject({ state: 'restricted', reasons: ['no_licence'], host: true });
		const both = run([host, tenantLic({ seats: 7 })], NOW, 99);
		expect(both).toMatchObject({ state: 'grace', reasons: ['expired'], host: true });
		expect(both.licence?.seats).toBe(7);
		expect(run([host, tenantLic({ tenant_id: '00000000-0000-4000-8000-000000000002' })]).reasons).toEqual([
			'no_licence'
		]);
		expect(run([lic({ host: true }), tenantLic({ expires_at: at(-20) })]).state).toBe('restricted');
	});

	it('explains each state in plain words', () => {
		expect(licenceNotice(run([lic()]))).toBeNull();
		expect(licenceNotice(run([lic({ expires_at: at(-3) })]))).toBe(
			`The licence expired on ${at(-3).slice(0, 10)}. Changes stop on ${at(11).slice(0, 10)}.`
		);
		expect(licenceNotice(run([]))).toBe('There is no licence for this organisation.');
		const hosted = run([lic({ host: true, expires_at: at(-3) }), tenantLic({ expires_at: at(50) })]);
		expect(licenceNotice(hosted)).toBe(
			`The licence expired on ${at(-3).slice(0, 10)}. Changes stop on ${at(11).slice(0, 10)}.`
		);
	});
});
