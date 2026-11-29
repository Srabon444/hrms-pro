import { expect, type Page } from '@playwright/test';
import { base32Decode, hotp, timeStep } from '../../src/lib/server/auth/totp';
import { E2E_PORTAL_URL, e2eEnv } from './env';

export const PASSWORD = 'portal e2e horse battery';
export const code = (secret: string, ahead = 0) => hotp(base32Decode(secret), timeStep(new Date()) + ahead);

export async function newStaff(roles: ('admin' | 'issuer' | 'approver')[]) {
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

export async function finishSetup(page: Page, token: string) {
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
