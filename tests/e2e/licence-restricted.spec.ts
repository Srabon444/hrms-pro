import { expect, test } from '@playwright/test';
import { signTest, testLicence } from '../licence';
import { fixture, signIn } from './fixtures';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

test('a lapsed licence keeps the organisation readable but refuses changes until the owner renews', async ({
	browser,
	request
}) => {
	const f = await fixture(request, { tenant: {}, users: [{ key: 'own', roles: ['owner'], employee: true }] });
	const root = `/t/${f.tenant!.slug}`;
	const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
	await signIn(page, f.users.own.email);
	await page.goto(`${root}/settings/licence`);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const code = (await page.getByTestId('request-code').textContent())!.trim();
	const { instance_id } = JSON.parse(Buffer.from(code.replace(/^HRMSR1\./, ''), 'base64url').toString());
	const install = async (customer: string, over: Parameters<typeof testLicence>[1]) => {
		const box = page.getByRole('region', { name: 'Install a licence' });
		await box.getByLabel('Or paste the licence').fill(signTest(testLicence(instance_id, { customer, ...over })));
		await box.getByRole('button', { name: 'Install licence' }).click();
		await expect(page.getByRole('status').filter({ hasText: `Licence for ${customer}` })).toBeVisible();
	};
	const now = Date.now();
	await install('Lapsed Co', { issued_at: iso(now), starts_at: iso(now - 30 * DAY), expires_at: iso(now - 20 * DAY) });
	await page.reload();
	await expect(page.getByTestId('licence-state')).toHaveText('Restricted');
	await expect(page.getByTestId('licence-banner')).toContainText('expired');

	await page.goto(`${root}/settings/organisation`);
	await page.getByLabel('Legal name').fill('Changed While Lapsed Ltd');
	await page.getByRole('button', { name: 'Save settings' }).click();
	await expect(page.getByTestId('licence-refused')).toHaveText(
		'Your licence does not allow changes. Ask the owner to renew it.'
	);
	await expect(page).toHaveURL(`${root}/settings/organisation?licence=refused`);
	await expect(page.getByLabel('Legal name')).not.toHaveValue('Changed While Lapsed Ltd');
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.getByRole('link', { name: 'Open licence settings' }).click();
	await expect(page).toHaveURL(`${root}/settings/licence`);
	await expect(page.getByTestId('licence-refused')).toHaveCount(0);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

	await install('Renewed Co', { issued_at: iso(now + 60_000) });
	await page.reload();
	await expect(page.getByTestId('licence-state')).toHaveText('Active');
	await expect(page.getByTestId('licence-banner')).toHaveCount(0);
});
