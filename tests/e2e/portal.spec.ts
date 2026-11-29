import { expect, test, type Page } from '@playwright/test';
import { base32Decode, hotp, timeStep } from '../../src/lib/server/auth/totp';
import { E2E_PORTAL_URL, E2E_URL, e2eEnv } from './env';

const PASSWORD = 'portal e2e horse battery';
const code = (secret: string, ahead = 0) => hotp(base32Decode(secret), timeStep(new Date()) + ahead);

test.use({ viewport: { width: 390, height: 844 } });

async function newStaff(roles: ('admin' | 'issuer')[]) {
	Object.assign(process.env, e2eEnv);
	const { createStaff } = await import('../../src/lib/server/portal/staff');
	const { closePortalPool } = await import('../../src/lib/server/portal/db');
	const email = `${roles[0]}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@vendor.test`;
	try {
		return { email, ...(await createStaff({ email, name: `Portal ${roles[0]}`, roles }, null)) };
	} finally {
		await closePortalPool();
	}
}

async function finishSetup(page: Page, token: string) {
	await page.goto(`${E2E_PORTAL_URL}/portal/setup/${token}`);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const secret = (await page.getByTestId('totp-secret').textContent())!.trim();
	await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
	await page.getByLabel('Repeat password').fill(PASSWORD);
	await page.getByLabel('Authenticator code').fill(code(secret));
	await page.getByRole('button', { name: 'Finish setup' }).click();
	await expect(page.getByTestId('recovery-codes').locator('li')).toHaveCount(10);
	return secret;
}

test('an admin sets up with two-factor, adds staff, signs out and signs in again', async ({ page }) => {
	const admin = await newStaff(['admin']);
	const secret = await finishSetup(page, admin.token);
	await page.getByRole('link', { name: 'Continue to the portal' }).click();
	await expect(page.getByText(`Signed in as Portal admin (${admin.email})`)).toBeVisible();

	await page.getByRole('navigation', { name: 'Portal' }).getByRole('link', { name: 'Staff' }).click();
	const add = page.getByRole('region', { name: 'Add staff' });
	const issuer = `issuer-${Date.now()}@vendor.test`;
	await add.getByLabel('Email').fill(issuer);
	await add.getByLabel('Name').fill('New issuer');
	await add.getByLabel('issuer').check();
	await add.getByRole('button', { name: 'Add and create setup link' }).click();
	await expect(page.getByTestId('setup-link')).toContainText(`${E2E_PORTAL_URL}/portal/setup/`);
	await expect(page.getByTestId('staff-row').filter({ hasText: issuer })).toContainText('Setup pending');

	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page.getByText('You have been signed out.')).toBeVisible();
	await page.getByLabel('Email').fill(admin.email);
	await page.getByLabel('Password').fill(PASSWORD);
	await page.getByRole('button', { name: 'Continue' }).click();
	await page.getByLabel('Code').fill(code(secret, 1));
	await page.getByRole('button', { name: 'Sign in' }).click();
	await expect(page.getByText(`Signed in as Portal admin (${admin.email})`)).toBeVisible();

	await page.goto(`${E2E_PORTAL_URL}/portal/audit`);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.getByRole('button', { name: 'Check the audit chain' }).click();
	await expect(page.getByText('The audit chain is intact.')).toBeVisible();
	await expect(page.getByRole('cell', { name: 'staff.create' }).first()).toBeVisible();
});

test('an issuer cannot open the admin pages', async ({ page }) => {
	const issuer = await newStaff(['issuer']);
	await finishSetup(page, issuer.token);
	await page.goto(`${E2E_PORTAL_URL}/portal`);
	await expect(page.getByRole('navigation', { name: 'Portal' }).getByRole('link', { name: 'Staff' })).toHaveCount(0);
	expect((await page.goto(`${E2E_PORTAL_URL}/portal/staff`))!.status()).toBe(403);
	expect((await page.goto(`${E2E_PORTAL_URL}/portal/audit`))!.status()).toBe(403);
	expect((await page.goto(`${E2E_PORTAL_URL}/portal/%73taff`))!.status()).toBe(403);
});

test('the portal and the app each answer only their own pages', async ({ page, request }) => {
	expect((await request.get(`${E2E_URL}/portal/login`)).status()).toBe(404);
	expect((await request.get(`${E2E_PORTAL_URL}/login`)).status()).toBe(404);
	expect((await request.get(`${E2E_PORTAL_URL}/t/demo/employees`)).status()).toBe(404);
	expect((await request.get(`${E2E_PORTAL_URL}/api/v1/employees`)).status()).toBe(404);
	expect((await request.get(`${E2E_URL}/%70ortal/login`)).status()).toBe(404);
	expect((await request.get(`${E2E_PORTAL_URL}/portal/%E0%A4%A`)).status()).toBeLessThan(500);
	await page.goto(`${E2E_PORTAL_URL}/`);
	await expect(page).toHaveURL(`${E2E_PORTAL_URL}/portal/login`);
	expect((await page.goto(`${E2E_PORTAL_URL}/portal/staff`))!.url()).toBe(`${E2E_PORTAL_URL}/portal/login`);
});
