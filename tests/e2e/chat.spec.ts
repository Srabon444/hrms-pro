import { expect, test, type Page } from '@playwright/test';
import { fixture, signIn } from './fixtures';

const PHONE = { width: 390, height: 844 };
const fits = async (page: Page) =>
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);

test('the owner turns on chat, messages a colleague, opens a channel they join and sees replies live, on a phone', async ({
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
	const ready = (p: Page) => p.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const own = await (await browser.newContext({ viewport: PHONE })).newPage();
	await signIn(own, f.users.own.email);
	await own.waitForURL(new RegExp(t));
	expect((await own.goto(`${t}/chat`))!.status()).toBe(404);

	await own.goto(`${t}/settings/modules`);
	await ready(own);
	await own.getByRole('checkbox', { name: /^Chat Direct messages/ }).check();
	await own.getByRole('button', { name: 'Save modules' }).click();
	await expect(own.getByText('Modules saved.')).toBeVisible();

	await own.goto(`${t}/chat`);
	await ready(own);
	const person = own.getByLabel('Person');
	await person.selectOption((await person.locator('option', { hasText: /^ela / }).getAttribute('value'))!);
	await own.getByRole('button', { name: 'Open' }).click();
	await own.waitForURL(new RegExp(`${t}/chat/[0-9a-f-]{36}$`));
	await ready(own);
	const dm = new URL(own.url()).pathname;
	await own.getByRole('textbox', { name: 'Message' }).fill('Welcome aboard!');
	await own.getByRole('button', { name: 'Send' }).click();
	await expect(own.getByTestId('chat-message')).toContainText('Welcome aboard!');
	await fits(own);

	await own.goto(`${t}/chat`);
	await ready(own);
	await own.getByLabel('Kind').selectOption('public');
	await own.getByLabel('Name').fill('Town hall');
	await own.getByRole('button', { name: 'Create' }).click();
	await own.waitForURL(new RegExp(`${t}/chat/[0-9a-f-]{36}$`));
	await ready(own);
	await own.getByRole('textbox', { name: 'Message' }).fill('First post');
	await own.getByRole('button', { name: 'Send' }).click();
	await expect(own.getByTestId('chat-message')).toContainText('First post');

	const ela = await (await browser.newContext({ viewport: PHONE })).newPage();
	await signIn(ela, f.users.ela.email);
	await ela.waitForURL(new RegExp(t));
	await ela.goto(`${t}/chat?tab=unread`);
	await ready(ela);
	await expect(ela.getByTestId('chat-unread')).toHaveText('1 new');
	await fits(ela);
	await ela.getByTestId('chat-channel').first().getByRole('link').click();
	await ready(ela);
	await expect(ela.getByTestId('chat-message')).toContainText('Welcome aboard!');
	await ela.getByRole('textbox', { name: 'Message' }).fill('Thanks!');
	await ela.getByRole('button', { name: 'Send' }).click();
	await expect(ela.getByTestId('chat-message')).toHaveCount(2);

	await ela.goto(`${t}/chat`);
	await ready(ela);
	await ela.getByRole('region', { name: 'Public channels' }).getByRole('link', { name: 'Town hall' }).click();
	await ready(ela);
	await expect(ela.getByTestId('chat-message')).toContainText('First post');
	await ela.getByRole('button', { name: 'Join channel' }).click();
	await expect(ela.getByRole('textbox', { name: 'Message' })).toBeVisible();
	await fits(ela);

	const stream = own.waitForResponse((r) => r.url().endsWith('/chat/stream'));
	await own.goto(dm);
	await ready(own);
	const live = await stream;
	expect(live.headers()['content-type']).toContain('text/event-stream');
	expect(live.headers()['cache-control']).toBe('no-store');
	await own.getByRole('textbox', { name: 'Message' }).fill('half typed');
	await ela.goto(dm);
	await ready(ela);
	await ela.getByRole('textbox', { name: 'Message' }).fill('Are you there?');
	await ela.getByRole('button', { name: 'Send' }).click();
	await expect(own.getByTestId('chat-message').filter({ hasText: 'Are you there?' })).toBeVisible();
	await expect(own.getByRole('textbox', { name: 'Message' })).toHaveValue('half typed');
	await fits(own);
});
