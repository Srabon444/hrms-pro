import { expect, test, type Page } from '@playwright/test';
import { fixture, signIn } from './fixtures';

const PHONE = { width: 390, height: 844 };
const fits = async (page: Page) =>
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);
const ready = (p: Page) => p.locator('html[data-hydrated]').waitFor({ state: 'attached' });

test('an approver and the claimant discuss an expense claim on its record, on a phone', async ({
	browser,
	request
}) => {
	test.setTimeout(90_000);
	const f = await fixture(request, {
		tenant: {},
		users: [
			{ key: 'own', roles: ['owner'], employee: true },
			{ key: 'ela', roles: ['employee'], employee: true }
		]
	});
	const t = `/t/${f.tenant!.slug}`;
	const own = await (await browser.newContext({ viewport: PHONE })).newPage();
	await signIn(own, f.users.own.email);
	await own.waitForURL(new RegExp(t));
	await own.goto(`${t}/settings/modules`);
	await ready(own);
	await own.getByRole('checkbox', { name: /^Chat Direct messages/ }).check();
	await own.getByRole('button', { name: 'Save modules' }).click();
	await expect(own.getByText('Modules saved.')).toBeVisible();
	await own.goto(`${t}/expenses`);
	await ready(own);
	const cats = own.getByRole('region', { name: 'Categories' });
	await cats.getByLabel('New category name').fill('Travel');
	await cats.getByRole('button', { name: 'Add category' }).click();
	await expect(own.getByRole('status')).toHaveText('Category saved.');

	const ela = await (await browser.newContext({ viewport: PHONE })).newPage();
	await signIn(ela, f.users.ela.email);
	await ela.waitForURL(new RegExp(t));
	await ela.goto(`${t}/expenses`);
	await ready(ela);
	const claim = ela.getByRole('region', { name: 'New claim' });
	await claim.getByLabel('Title').fill('Client visit');
	const item = claim.getByRole('group').nth(0);
	await item.getByLabel('Category').selectOption({ label: 'Travel' });
	await item.getByLabel('Date').fill('2026-01-05');
	await item.getByLabel('Description').fill('Taxi');
	await item.getByLabel('Amount (৳)').fill('650');
	await claim.getByRole('button', { name: 'Send claim' }).click();
	await expect(ela.getByRole('status')).toHaveText('Expense claim sent for approval.');

	await own.goto(`${t}/expenses`);
	await ready(own);
	await own.getByTestId('expense-to-approve').getByRole('link', { name: 'Discuss Client visit' }).click();
	await ready(own);
	const room = own.getByRole('region', { name: 'Discussion' });
	await expect(room.getByRole('heading', { name: 'Discussion: Client visit' })).toBeVisible();
	await expect(room.getByText('No messages yet.')).toBeVisible();
	await room.getByLabel('Write in the discussion').fill('Please add the taxi receipt');
	await room.getByRole('button', { name: 'Post' }).click();
	await expect(own.getByRole('region', { name: 'Discussion' }).getByRole('status')).toHaveText('Message posted.');
	await expect(own.getByTestId('discussion-message')).toContainText('Please add the taxi receipt');
	await fits(own);

	await ela.goto(`${t}/notifications`);
	await ready(ela);
	await ela
		.getByTestId('notification')
		.filter({ hasText: 'New message in a discussion' })
		.getByRole('link', { name: 'Open' })
		.click();
	await ready(ela);
	const mine = ela.getByRole('region', { name: 'Discussion' });
	await expect(mine.getByTestId('discussion-message')).toContainText('Please add the taxi receipt');
	await mine.getByLabel('Write in the discussion').fill('Uploading it now');
	await mine.getByRole('button', { name: 'Post' }).click();
	await expect(ela.getByTestId('discussion-message')).toHaveCount(2);
	await ela.getByTestId('discussion-message').nth(1).getByRole('button', { name: 'Remove' }).click();
	await expect(ela.getByRole('region', { name: 'Discussion' }).getByRole('status')).toHaveText('Message removed.');
	await expect(ela.getByTestId('discussion-message').nth(1)).toContainText('Message removed.');
	await expect(ela.getByTestId('discussion-message').nth(0).getByRole('button', { name: 'Remove' })).toHaveCount(0);
	await fits(ela);

	await own.getByRole('region', { name: 'Discussion' }).getByRole('link', { name: 'Refresh' }).click();
	await ready(own);
	await expect(own.getByTestId('discussion-message').nth(1)).toContainText('Message removed.');
});
