import { expect, test } from '@playwright/test';
import { signTest, testLicence } from '../licence';
import { fixture, signIn } from './fixtures';

test('an owner reads the licence and installs a renewed one on a phone', async ({ browser, request }) => {
	const f = await fixture(request, { tenant: {}, users: [{ key: 'own', roles: ['owner'], employee: true }] });
	const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
	await signIn(page, f.users.own.email);
	await page.goto(`/t/${f.tenant!.slug}/settings`);
	await page.getByRole('link', { name: 'Licence', exact: true }).click();
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await expect(page.getByTestId('licence-state')).toHaveText('Active');
	await expect(page.getByTestId('licence-banner')).toHaveCount(0);
	const code = (await page.getByTestId('request-code').textContent())!.trim();
	const { instance_id } = JSON.parse(Buffer.from(code.replace(/^HRMSR1\./, ''), 'base64url').toString());
	const box = page.getByRole('region', { name: 'Install a licence' });
	await box.getByLabel('Or paste the licence').fill('HRMSL1.bad.t1:bad');
	await box.getByRole('button', { name: 'Install licence' }).click();
	await expect(page.getByRole('alert').filter({ hasText: 'signature is not valid' })).toBeVisible();
	await box.getByLabel('Licence file').setInputFiles({
		name: 'renewal.lic',
		mimeType: 'text/plain',
		buffer: Buffer.from(signTest(testLicence(instance_id, { customer: 'Phone Renewal Co' })))
	});
	await box.getByRole('button', { name: 'Install licence' }).click();
	await expect(
		page.getByRole('status').filter({ hasText: 'Licence for Phone Renewal Co (version 1) installed.' })
	).toBeVisible();
	await expect(page.getByRole('region', { name: 'Licence status' })).toContainText('Phone Renewal Co');
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
