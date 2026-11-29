import { expect, test, type APIRequestContext, type Browser } from '@playwright/test';
import { signTest, testLicence } from '../licence';
import { E2E_PORTAL_URL } from './env';
import { fixture, signIn } from './fixtures';
import { finishSetup, newStaff } from './portal-helpers';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

test.describe.configure({ mode: 'serial' });

async function asOwner(browser: Browser, request: APIRequestContext) {
	const f = await fixture(request, { tenant: {}, users: [{ key: 'own', roles: ['owner'], employee: true }] });
	const root = `/t/${f.tenant!.slug}`;
	const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
	await signIn(page, f.users.own.email);
	await page.goto(`${root}/settings/licence`);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const code = (await page.getByTestId('request-code').textContent())!.trim();
	const { instance_id } = JSON.parse(Buffer.from(code.replace(/^HRMSR1\./, ''), 'base64url').toString());
	const install = async (customer: string, over: Parameters<typeof testLicence>[1]) => {
		await page.goto(`${root}/settings/licence`);
		await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
		const box = page.getByRole('region', { name: 'Install a licence' });
		await box.getByLabel('Or paste the licence').fill(signTest(testLicence(instance_id, { customer, ...over })));
		await box.getByRole('button', { name: 'Install licence' }).click();
		await expect(page.getByRole('status').filter({ hasText: `Licence for ${customer}` })).toBeVisible();
	};
	return { root, page, install, code };
}

test('staff issue an offline licence in the portal, a second signs it, the owner installs it, then activates it online', async ({
	browser,
	request
}) => {
	const { page: owner, root, code } = await asOwner(browser, request);
	const phone = { viewport: { width: 390, height: 844 } };
	const issuer = await (await browser.newContext(phone)).newPage();
	await finishSetup(issuer, (await newStaff(['issuer'])).token);
	const customer = `Portal Co ${Date.now()}`;
	await issuer.goto(`${E2E_PORTAL_URL}/portal/customers`);
	await issuer.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const add = issuer.getByRole('region', { name: 'Add customer' });
	await add.getByLabel('Name').fill(customer);
	await add.getByRole('button', { name: 'Add customer' }).click();
	await issuer
		.getByTestId('customer-row')
		.filter({ hasText: customer })
		.getByRole('link', { name: 'Issue a licence' })
		.click();
	await issuer.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const terms = issuer.getByRole('form', { name: 'Licence terms' });
	await expect(terms.getByLabel('Customer')).toHaveValue(/.+/);
	await terms.getByLabel('Request code').fill(code);
	await terms.getByLabel('Seats').fill('1000000');
	await terms.getByLabel('Organisations at most').fill('100000');
	for (const f of ['api', 'sso', 'scim', 'webhooks', 'ai_platform']) await terms.getByLabel(f, { exact: true }).check();
	await terms.getByRole('button', { name: 'Issue licence' }).click();
	await expect(issuer.getByTestId('version-row')).toContainText('Waiting for approval');
	await expect(issuer.getByRole('button', { name: 'Approve and sign' })).toHaveCount(0);
	expect(await issuer.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

	const approver = await (await browser.newContext(phone)).newPage();
	await finishSetup(approver, (await newStaff(['approver'])).token);
	await approver.goto(`${E2E_PORTAL_URL}/portal/licences`);
	await approver
		.getByRole('region', { name: 'Waiting for your approval' })
		.getByRole('link', { name: customer })
		.click();
	await approver.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await approver.getByRole('button', { name: 'Approve and sign' }).click();
	await expect(approver.getByRole('status').filter({ hasText: 'Approved and signed.' })).toBeVisible();
	const [download] = await Promise.all([
		approver.waitForEvent('download'),
		approver.getByRole('link', { name: 'Download version 1' }).click()
	]);
	const file = await download.path();

	await owner.goto(`${root}/settings/licence`);
	await owner.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const box = owner.getByRole('region', { name: 'Install a licence' });
	await box.getByLabel('Licence file').setInputFiles(file);
	await box.getByRole('button', { name: 'Install licence' }).click();
	await expect(
		owner.getByRole('status').filter({ hasText: `Licence for ${customer} (version 1) installed.` })
	).toBeVisible();
	await expect(owner.getByTestId('licence-state')).toHaveText('Active');

	await issuer.goto(`${E2E_PORTAL_URL}/portal/licences`);
	await issuer.getByTestId('licence-row').filter({ hasText: customer }).getByRole('link').first().click();
	await issuer.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const renew = issuer.getByRole('form', { name: 'New version' });
	await renew.getByLabel('Mode').selectOption('online');
	await renew.getByRole('button', { name: 'Issue new version' }).click();
	await expect(issuer.getByRole('status').filter({ hasText: 'Version 2 waits for approval.' })).toBeVisible();
	const licenceUrl = issuer.url();
	await approver.goto(licenceUrl);
	await approver.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await approver.getByRole('button', { name: 'Approve and sign' }).click();
	await expect(approver.getByRole('status').filter({ hasText: 'Approved and signed.' })).toBeVisible();
	await issuer.reload();
	await issuer.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const online = issuer.getByRole('region', { name: 'Online activation' });
	await online.getByRole('button', { name: 'Create activation code' }).click();
	const activation = (await online.getByTestId('activation-code').textContent())!.trim();
	expect(activation).toMatch(/^HRMSC1\./);
	expect(await issuer.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

	await owner.reload();
	await owner.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await expect(owner.getByTestId('licence-lease')).toHaveCount(0);
	const activate = owner.getByRole('region', { name: 'Activate an online licence' });
	await activate.getByLabel('Activation code').fill(activation);
	await activate.getByRole('button', { name: 'Activate' }).click();
	await expect(
		owner.getByRole('status').filter({ hasText: `Licence for ${customer} (version 2) activated.` })
	).toBeVisible();
	await expect(owner.getByTestId('licence-state')).toHaveText('Active');
	await expect(owner.getByTestId('licence-lease')).toContainText('Activated');
	expect(await owner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await issuer.reload();
	await expect(issuer.getByTestId('activation-row').first()).toContainText('Active');
	await expect(issuer.getByTestId('activation-row').first()).toContainText('last seen');
	await expect(owner.getByTestId('licence-lease-stale')).toHaveCount(0);
	expect(await issuer.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('a lapsed licence keeps the organisation readable but refuses changes until the owner renews', async ({
	browser,
	request
}) => {
	const { root, page, install } = await asOwner(browser, request);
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

test('suites outside the licence leave the menu and their pages answer not found', async ({ browser, request }) => {
	const { root, page, install } = await asOwner(browser, request);
	const now = Date.now();
	await install('Payroll Only Co', { suites: ['payroll'], issued_at: iso(now + 120_000) });
	await page.goto(root);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.getByRole('button', { name: 'Menu' }).click();
	await expect(page.getByRole('link', { name: 'Payroll', exact: true })).toBeVisible();
	await expect(page.getByRole('link', { name: 'Assets', exact: true })).toHaveCount(0);
	expect((await page.goto(`${root}/assets`))?.status()).toBe(404);
	expect((await page.goto(`${root}/payslips`))?.status()).toBe(200);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

	await install('Everything Co', { issued_at: iso(now + 180_000) });
	expect((await page.goto(`${root}/assets`))?.status()).toBe(200);
	await page.goto(root);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.getByRole('button', { name: 'Menu' }).click();
	await expect(page.getByRole('link', { name: 'Assets', exact: true })).toBeVisible();
});
