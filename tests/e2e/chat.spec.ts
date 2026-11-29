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

test('people reply in threads, react, edit and remove, HR handles a report and owners export, on a phone', async ({
	browser
}) => {
	test.setTimeout(120_000);
	const ctx = await browser.newContext({ viewport: PHONE });
	const f = await fixture(ctx.request, {
		tenant: {},
		users: [
			{ key: 'own', roles: ['owner'], employee: true },
			{ key: 'two', roles: ['owner'], employee: true },
			{ key: 'ela', roles: ['employee'], employee: true },
			{ key: 'hr', roles: ['hr_admin'], employee: true }
		]
	});
	const t = `/t/${f.tenant!.slug}`;
	const ready = (p: Page) => p.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const open = async (key: string) => {
		const p = await (await browser.newContext({ viewport: PHONE })).newPage();
		await signIn(p, f.users[key].email);
		await p.waitForURL(new RegExp(t));
		return p;
	};
	const own = await open('own');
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
	await own.getByRole('textbox', { name: 'Message' }).fill('Hello there');
	await own.getByRole('button', { name: 'Send' }).click();
	const first = own.getByTestId('chat-message').filter({ hasText: 'Hello there' });
	await expect(first).toBeVisible();

	await first.getByText('React', { exact: true }).click();
	await first.getByRole('button', { name: 'React with 👍' }).click();
	await expect(own.getByRole('button', { name: '👍 1, you reacted' })).toBeVisible();

	await own.getByTestId('chat-message').getByText('Edit', { exact: true }).click();
	await own.getByRole('textbox', { name: 'Edit message' }).fill('Hello again');
	await own.getByRole('button', { name: 'Save' }).click();
	const edited = own.getByTestId('chat-message').filter({ hasText: 'Hello again' });
	await expect(edited).toContainText('edited');

	await edited.getByRole('link', { name: 'Reply' }).click();
	await ready(own);
	await expect(own.getByRole('region', { name: 'Thread' })).toBeVisible();
	await own.getByRole('textbox', { name: 'Message' }).fill('In the thread');
	await own.getByRole('button', { name: 'Reply' }).click();
	await expect(own.getByRole('list', { name: 'Replies' })).toContainText('In the thread');
	await fits(own);
	await own.getByRole('link', { name: 'Back to the conversation' }).click();
	await ready(own);
	await expect(own.getByRole('link', { name: '1 reply' })).toBeVisible();

	const ela = await open('ela');
	await ela.goto(dm);
	await ready(ela);
	await ela
		.getByTestId('chat-message')
		.filter({ hasText: 'Hello again' })
		.getByRole('button', { name: 'Report' })
		.click();
	await expect(ela.getByText('Reported to HR.')).toBeVisible();

	const hr = await open('hr');
	await hr.goto(`${t}/chat`);
	await ready(hr);
	await hr.getByRole('link', { name: 'Reports (1)' }).click();
	await ready(hr);
	await expect(hr.getByTestId('chat-report')).toContainText('Hello again');
	await fits(hr);
	await hr.getByRole('button', { name: 'Remove message' }).click();
	await expect(hr.getByText('Message removed.')).toBeVisible();
	await expect(hr.getByText('No open reports.')).toBeVisible();
	await ela.reload();
	await ready(ela);
	await expect(ela.getByTestId('chat-message').first()).toContainText('Message removed.');

	await own.goto(`${t}/chat/exports`);
	await ready(own);
	await own.getByLabel('Reason (10 to 500 characters)').fill('Review of a reported conversation');
	const people = own.getByLabel('People (up to 50)');
	await people.selectOption((await people.locator('option', { hasText: /^own / }).getAttribute('value'))!);
	const today = await own.getByLabel('From', { exact: true }).getAttribute('max');
	await own.getByLabel('From', { exact: true }).fill(today!);
	await own.getByLabel('To', { exact: true }).fill(today!);
	await own.getByRole('button', { name: 'Ask for approval' }).click();
	await expect(own.getByText('Export requested.', { exact: false })).toBeVisible();
	await expect(own.getByRole('button', { name: 'Approve' })).toHaveCount(0);
	await fits(own);

	const two = await open('two');
	await two.goto(`${t}/chat/exports`);
	await ready(two);
	await two.getByRole('button', { name: 'Approve' }).click();
	await expect(two.getByText('Export approved.')).toBeVisible();

	await own.reload();
	await ready(own);
	const link = own.getByRole('link', { name: 'Download CSV' });
	const csv = await own.request.get(new URL((await link.getAttribute('href'))!, own.url()).toString());
	expect(csv.status()).toBe(200);
	expect(csv.headers()['content-type']).toContain('text/csv');
	const text = await csv.text();
	expect(text).toContain('In the thread');
	expect(text).toContain('Hello again');
	expect(text).toContain('Hello there');
});
