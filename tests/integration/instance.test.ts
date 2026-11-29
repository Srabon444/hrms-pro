import { generateKeyPairSync } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { appPool, authPool, closePools, ownerPool } from '../../src/lib/server/db';
import { ensureInstance, instanceIdentity, instanceIdOf } from '../../src/lib/server/instance';
import { load } from '../../src/routes/platform/+page.server';
import { createTenant, createUser } from './helpers';

afterAll(closePools);

const row = async () =>
	(
		await ownerPool().sql<{ instance_id: string; public_key: string; private_key: string }[]>`select * from instance`
	)[0];

const platform = () =>
	(load as unknown as (e: unknown) => Promise<unknown>)({
		locals: { user: { userId: 'x', isPlatformAdmin: true, totpEnabled: true } }
	});

describe('instance identity', () => {
	it('migrate creates one identity that later runs keep', async () => {
		const before = await row();
		await ensureInstance();
		await ensureInstance();
		const rows = await ownerPool().sql`select instance_id from instance`;
		expect(rows).toHaveLength(1);
		expect((await row()).instance_id).toBe(before.instance_id);
		const me = await instanceIdentity();
		expect(me.instanceId).toBe(before.instance_id);
		expect(me.instanceId).toBe(instanceIdOf(before.public_key));
		expect(before.private_key).not.toContain('PRIVATE KEY');
		await expect(
			ownerPool().sql`insert into instance (id, instance_id, public_key, private_key) values (2, 'x', 'x', 'x')`
		).rejects.toThrow(/instance_single_ck/);
	});

	it('the app role cannot read it and the auth role cannot change it', async () => {
		await expect(appPool().sql`select instance_id from instance`).rejects.toThrow(/permission denied/);
		await expect(authPool().sql`update instance set instance_id = 'other'`).rejects.toThrow(/permission denied/);
		await expect(authPool().sql`delete from instance`).rejects.toThrow(/permission denied/);
	});

	it('refuses an identity whose id or public key was edited to match another install', async () => {
		const original = await row();
		const other = generateKeyPairSync('ed25519')
			.publicKey.export({ type: 'spki', format: 'der' })
			.toString('base64url');
		try {
			await ownerPool().sql`update instance set instance_id = ${instanceIdOf(other)}`;
			await expect(instanceIdentity()).rejects.toThrow('does not match');
			await ownerPool().sql`update instance set public_key = ${other}`;
			await expect(instanceIdentity()).rejects.toThrow('does not match');
			await ownerPool()
				.sql`update instance set instance_id = ${original.instance_id}, public_key = ${original.public_key}, private_key = 'k1:bad:bad:bad'`;
			await expect(instanceIdentity()).rejects.toThrow('does not match');
			const page = (await platform()) as { instance: unknown; tenants: unknown[] };
			expect(page.instance).toMatch(/^The installation identity does not match its key/);
			expect(Array.isArray(page.tenants)).toBe(true);
		} finally {
			await ownerPool()
				.sql`update instance set instance_id = ${original.instance_id}, public_key = ${original.public_key}, private_key = ${original.private_key}`;
		}
		expect((await instanceIdentity()).instanceId).toBe(original.instance_id);
		expect(((await platform()) as { instance: { instanceId: string } }).instance.instanceId).toBe(original.instance_id);
	});

	it('counts seats as live employees plus active members without an employee, suspended organisations included', async () => {
		const t = await createTenant('usage');
		const sql = ownerPool().sql;
		const usage = async (id: string | null) =>
			(await authPool().sql<{ tenants: number; seats: number }[]>`select * from licence_usage(${id})`)[0];
		const emp = (code: string, status: string) =>
			sql`insert into employees (tenant_id, code, full_name, employment_type, status, join_date)
				values (${t.id}, ${code}, ${code}, 'full_time', ${status}, '2024-01-01') returning id`;
		const [linked] = await emp('E1', 'active');
		await emp('E2', 'notice');
		await emp('E3', 'exited');
		const member = async (status: string, employeeId: string | null) =>
			sql`insert into memberships (tenant_id, user_id, employee_id, status)
				values (${t.id}, ${(await createUser()).id}, ${employeeId}, ${status})`;
		await member('active', linked.id);
		await member('active', null);
		await member('disabled', null);
		expect(await usage(t.id)).toEqual({ tenants: 1, seats: 3 });
		expect((await usage(null)).seats).toBeGreaterThanOrEqual(3);
		await sql`update tenants set status = 'suspended' where id = ${t.id}`;
		expect(await usage(t.id)).toEqual({ tenants: 0, seats: 3 });
		expect((await appPool().sql<{ seats: number }[]>`select seats from licence_usage(${t.id})`)[0].seats).toBe(3);
	});
});
