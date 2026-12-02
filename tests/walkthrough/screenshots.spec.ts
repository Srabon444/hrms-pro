import { test, type Page } from '@playwright/test';
import { demoPaths, signIn, signOut } from './helpers';

test.use({ video: 'off', launchOptions: { slowMo: 0 } });

async function shot(page: Page, path: string, name: string) {
	if (path) await page.goto(`/t/demo${path}`);
	await page.waitForLoadState('networkidle');
	await page.screenshot({ path: `screenshots/${name}.png` });
}

test('README screenshots', async ({ page }) => {
	const { IMRAN_LEAVE } = await demoPaths();
	await signIn(page, 'owner@demo.local');
	await shot(page, '', 'home');
	await page.getByRole('heading', { name: 'People', exact: true }).scrollIntoViewIfNeeded();
	await page.mouse.wheel(0, -60);
	await page.waitForTimeout(800);
	await shot(page, '', 'home-charts');
	await shot(page, '/employees', 'employees');
	await page.goto('/t/demo/payroll');
	await page.locator('a[href*="payroll?run="]').first().click();
	await page.waitForURL(/payroll\?run=/);
	await shot(page, '', 'payroll');
	await shot(page, '/settings/roles', 'roles');
	await shot(page, '/settings/licence', 'licence');
	await signOut(page);

	await signIn(page, 'hr@demo.local');
	await page.goto('/t/demo/recruitment');
	await page.getByRole('link', { name: 'Senior Backend Engineer' }).click();
	await page.waitForURL(/recruitment\/.+/);
	await shot(page, '', 'recruitment');
	await shot(page, IMRAN_LEAVE.replace('/t/demo', ''), 'leave-approval');
});
