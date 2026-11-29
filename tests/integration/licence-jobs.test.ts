import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePools } from '../../src/lib/server/db';
import { LIFECYCLE_STEPS, processors, STEP_CLASS, tenantsFor } from '../../src/lib/server/jobs';
import { jobTenants, tenantRestricted } from '../../src/lib/server/licence';
import { SYSTEM_MAIL, type Mail } from '../../src/lib/server/mail';
import { notify as notifyMails } from '../../src/lib/server/notifications';
import { addMember, seedTenant } from '../../src/lib/server/platform/tenants';
import { closeQueues } from '../../src/lib/server/queue';
import { closeRedis } from '../../src/lib/server/redis';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { waitForMail } from '../mailpit';
import { whileRestricted } from '../licence';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

let tenant: { id: string };
let ownerId: string;
let ownerEmail: string;
const mailTo = async (to: string) => {
	const res = await fetch(
		`${process.env.MAILPIT_URL ?? 'http://localhost:58025'}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`
	);
	return ((await res.json()) as { messages: { Subject: string }[] }).messages.map((m) => m.Subject).sort();
};
const deliver = (mail: Mail) => processors.mail({ data: mail } as Job, '');

beforeAll(async () => {
	tenant = await createTenant('jobs');
	await withTenant(systemCtx(tenant.id), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	const u = await createUser();
	ownerEmail = u.email;
	ownerId = await withTenant(systemCtx(tenant.id), (tx) => addMember(tx, tenant.id, u.id, ['owner']));
});

afterAll(() => Promise.all([closePools(), closeRedis(), closeQueues()]));

describe('background jobs and the licence', () => {
	it('marks tenants without a covering licence as restricted for jobs', async () => {
		const mine = async () => (await jobTenants()).find((t) => t.id === tenant.id);
		expect(await mine()).toMatchObject({ restricted: false });
		await whileRestricted(async () => {
			expect(await mine()).toMatchObject({ restricted: true });
			expect(await tenantRestricted(tenant.id)).toBe(true);
		});
		expect(await tenantRestricted(tenant.id)).toBe(false);
	});

	it('runs every step for active tenants and only the always steps for restricted ones', () => {
		const all = [
			{ id: 'a', slug: 'a', restricted: false },
			{ id: 'r', slug: 'r', restricted: true }
		];
		const steps = Object.keys(LIFECYCLE_STEPS) as (keyof typeof LIFECYCLE_STEPS)[];
		for (const step of steps)
			expect(tenantsFor(step, all).map((t) => t.id)).toEqual(STEP_CLASS[step] === 'always' ? ['a', 'r'] : ['a']);
		expect(steps.filter((s) => STEP_CLASS[s] === 'unrestricted').sort()).toEqual(
			['attrition', 'celebrations', 'eventReminders', 'formReminders', 'learning', 'mealBills', 'webhooks'].sort()
		);
	});

	it('sends only security mail for a restricted tenant', async () => {
		const to = `${randomUUID()}@test.local`;
		await whileRestricted(async () => {
			await deliver({ to, tenantId: tenant.id, subject: 'Dropped notice', text: 'x' });
			await deliver({ to, tenantId: tenant.id, security: true, subject: 'Role changed', text: 'x' });
			await deliver({ to, tenantId: SYSTEM_MAIL, subject: 'Reset your password', text: 'x' });
			const [leaver] = await withTenant(systemCtx(tenant.id), (tx) =>
				notifyMails(tx, tenant.id, [ownerId], { category: 'people', title: 'Lee has left' }, 'jobs')
			);
			const [notice] = await withTenant(systemCtx(tenant.id), (tx) =>
				notifyMails(tx, tenant.id, [ownerId], { category: 'events', title: 'Event soon' }, 'jobs')
			);
			await deliver(leaver);
			await deliver(notice);
		});
		await deliver({ to, tenantId: tenant.id, subject: 'Normal notice', text: 'x' });
		await waitForMail(to, 15_000, 'Normal notice');
		expect(await mailTo(to)).toEqual(['Normal notice', 'Reset your password', 'Role changed']);
		await waitForMail(ownerEmail, 15_000, 'Lee has left');
		expect(await mailTo(ownerEmail)).toEqual(['Lee has left']);
	});

	it('skips webhook and meal bill jobs of a restricted tenant', async () => {
		const webhook = () =>
			processors.webhooks({ data: { tenantId: tenant.id, deliveryId: 'x', attempt: 1 } } as Job, '');
		const bill = () => processors['meal-bills']({ data: { tenantId: tenant.id, billId: 'x' } } as Job, '');
		await whileRestricted(async () => {
			await expect(webhook()).resolves.toBeUndefined();
			await expect(bill()).resolves.toBeUndefined();
		});
		await expect(webhook()).rejects.toThrow();
		await expect(bill()).rejects.toThrow();
	});
});
