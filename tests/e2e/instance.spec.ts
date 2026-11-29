import { expect, test } from '@playwright/test';
import { base32Decode, hotp, newTotpSecret, timeStep } from '../../src/lib/server/auth/totp';
import { fixture, signIn } from './fixtures';

test('a platform admin reads the installation request code on a phone', async ({ browser, request }) => {
	const secret = newTotpSecret();
	const f = await fixture(request, { users: [{ key: 'padmin', platformAdmin: true, totpSecret: secret }] });
	const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
	await signIn(page, f.users.padmin.email);
	await page.getByLabel('Code').fill(hotp(base32Decode(secret), timeStep(new Date())));
	await page.getByRole('button', { name: 'Verify' }).click();
	await page.goto('/platform');
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const box = page.getByRole('region', { name: 'This installation' });
	await expect(box.getByRole('heading', { name: 'This installation' })).toBeVisible();
	const code = (await box.getByTestId('request-code').textContent())!.trim();
	const payload = JSON.parse(Buffer.from(code.replace(/^HRMSR1\./, ''), 'base64url').toString());
	await expect(box).toContainText(payload.instance_id);
	expect(payload.public_key.length).toBeGreaterThan(40);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
