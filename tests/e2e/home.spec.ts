import { expect, test } from '@playwright/test';
import { fixture, signIn } from './fixtures';

test('the home page shows each person the cards their role needs', async ({ page, browser }) => {
	const f = await fixture(page.request, {
		tenant: {},
		users: [
			{ key: 'hr', roles: ['hr_admin'] },
			{ key: 'ela', roles: ['employee'], employee: true }
		]
	});
	const slug = f.tenant!.slug;
	await signIn(page, f.users.hr.email);
	await expect(page).toHaveURL(/\/t\//);
	await page.goto(`/t/${slug}`);
	await expect(page.getByRole('region', { name: 'Headcount this month' })).toBeVisible();
	await expect(page.getByTestId('headcount')).toContainText('Now');
	await expect(page.getByRole('region', { name: 'Leave balance' })).toHaveCount(0);

	const ctx = await browser.newContext();
	const ela = await ctx.newPage();
	await signIn(ela, f.users.ela.email);
	await expect(ela).toHaveURL(/\/t\//);
	await ela.goto(`/t/${slug}`);
	await expect(ela.getByRole('region', { name: 'Leave balance' })).toBeVisible();
	await expect(ela.getByRole('region', { name: 'Today', exact: true })).toContainText('You have not clocked in today.');
	await expect(ela.getByRole('region', { name: 'Headcount this month' })).toHaveCount(0);
	await expect(ela.getByRole('region', { name: 'Last payroll run' })).toHaveCount(0);
	await ctx.close();
});

test('the home page charts what each role may see, with the same numbers as a table', async ({ page, browser }) => {
	const f = await fixture(page.request, {
		tenant: {},
		users: [
			{ key: 'hr', roles: ['hr_admin'] },
			{ key: 'ela', roles: ['employee'], employee: true }
		]
	});
	const slug = f.tenant!.slug;
	await signIn(page, f.users.hr.email);
	await expect(page).toHaveURL(/\/t\//);
	await page.goto(`/t/${slug}`);
	const trend = page.getByRole('region', { name: 'Headcount, last 12 months' });
	await expect(trend.getByRole('img')).toBeVisible();
	await expect(trend).toContainText('1 person now');
	await trend.getByText('Show as table').click();
	await expect(trend.getByRole('row').last()).toContainText('1');
	await expect(page.getByRole('region', { name: 'My leave this year' })).toHaveCount(0);
	const links = await page
		.locator('[data-testid^="chart-"]')
		.evaluateAll((charts) => charts.map((c) => c.closest('section')!.querySelector('h2 a')!.getAttribute('href')!));
	expect(links.length).toBeGreaterThan(5);
	for (const href of new Set(links)) expect((await page.request.get(href)).status(), href).toBe(200);
	await page.screenshot({ path: 'test-results/home-dashboard-hr.png', fullPage: true });

	await page.setViewportSize({ width: 390, height: 844 });
	await page.reload();
	await expect(trend.getByRole('img')).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

	const ctx = await browser.newContext();
	const ela = await ctx.newPage();
	await signIn(ela, f.users.ela.email);
	await expect(ela).toHaveURL(/\/t\//);
	await ela.goto(`/t/${slug}`);
	await expect(ela.getByRole('region', { name: 'My leave this year' }).getByRole('img')).toBeVisible();
	await expect(ela.getByRole('region', { name: 'Headcount, last 12 months' })).toHaveCount(0);
	await expect(ela.getByRole('region', { name: 'Payroll cost, last 12 months' })).toHaveCount(0);
	await ela.screenshot({ path: 'test-results/home-dashboard-employee.png', fullPage: true });
	await ctx.close();
});
