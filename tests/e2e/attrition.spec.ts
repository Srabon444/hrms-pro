import { expect, test, type Page } from '@playwright/test';
import { fixture, signIn } from './fixtures';

const PHONE = { width: 390, height: 844 };
const fits = async (page: Page) =>
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);

test('the owner turns on retention risk, reads team aggregates, then opens the people list on a phone', async ({
	browser,
	request
}) => {
	test.setTimeout(90_000);
	const f = await fixture(request, {
		tenant: {},
		users: [
			{ key: 'own', roles: ['owner'], employee: true },
			{ key: 'hr', roles: ['hr_admin'], employee: true },
			{ key: 'ela', roles: ['employee'], employee: true, manager: 'own' }
		]
	});
	const t = `/t/${f.tenant!.slug}`;
	const ready = (p: Page) => p.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const own = await (await browser.newContext({ viewport: PHONE })).newPage();
	await signIn(own, f.users.own.email);
	await own.waitForURL(new RegExp(t));
	expect((await own.goto(`${t}/analytics`))!.status()).toBe(404);

	await own.goto(`${t}/settings/modules`);
	await ready(own);
	await own.getByLabel('Retention risk and headcount forecast').check();
	await own.getByRole('button', { name: 'Save modules' }).click();
	await expect(own.getByText('Modules saved.')).toBeVisible();

	await own.goto(`${t}/analytics`);
	await ready(own);
	await expect(own.getByText(/never to make automated decisions/)).toBeVisible();
	await expect(own.getByRole('region', { name: 'By department' }).getByTestId('risk-group')).toHaveCount(1);
	await expect(own.getByRole('region', { name: 'By team' }).getByTestId('risk-group')).toHaveCount(2);
	await expect(own.getByTestId('risk-person')).toHaveCount(0);
	await expect(own.getByRole('region', { name: 'Headcount forecast' }).getByTestId('forecast-row')).toHaveCount(1);
	await fits(own);

	await own.getByRole('link', { name: 'Show people' }).click();
	await own.waitForURL(/people=1/);
	await ready(own);
	await expect(own.getByTestId('risk-person')).toHaveCount(3);
	await expect(own.getByTestId('risk-person').first()).toContainText('Under 1 year of service');
	await fits(own);

	const hr = await (await browser.newContext({ viewport: PHONE })).newPage();
	await signIn(hr, f.users.hr.email);
	await hr.waitForURL(new RegExp(t));
	expect((await hr.goto(`${t}/analytics?people=1`))!.status()).toBe(403);
});
