import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import postgres from 'postgres';
import { base32Decode, hotp, timeStep } from '../../src/lib/server/auth/totp';
import { WALK_PORTAL_URL, walkEnv } from './env';

export const PASSWORD = process.env.SEED_PASSWORD ?? '';

export async function caption(page: Page, title: string, detail = '', ms = 3800) {
	await page.evaluate(
		([t, d]) => {
			document.getElementById('walk-caption')?.remove();
			const box = document.createElement('div');
			box.id = 'walk-caption';
			box.style.cssText =
				'position:fixed;right:24px;bottom:24px;z-index:9999;max-width:560px;padding:14px 18px;border-radius:12px;background:rgba(10,34,28,.92);color:#fff;font:500 18px/1.35 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.25);pointer-events:none';
			box.innerHTML = `<div style="font-weight:700">${t}</div>${d ? `<div style="margin-top:4px;font-weight:400;font-size:15px;opacity:.85">${d}</div>` : ''}`;
			document.body.append(box);
		},
		[title, detail]
	);
	await page.waitForTimeout(ms);
}

export async function chapter(page: Page, title: string, detail: string) {
	await page.evaluate(
		([t, d]) => {
			document.getElementById('walk-caption')?.remove();
			const box = document.createElement('div');
			box.id = 'walk-chapter';
			box.style.cssText =
				'position:fixed;inset:0;z-index:10000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:rgba(10,34,28,.94);color:#fff;font:600 44px/1.2 system-ui,sans-serif;text-align:center;padding:0 10%';
			box.innerHTML = `<div>${t}</div><div style="font-weight:400;font-size:22px;opacity:.85;max-width:900px">${d}</div>`;
			document.body.append(box);
		},
		[title, detail]
	);
	await page.waitForTimeout(3500);
	await page.evaluate(() => document.getElementById('walk-chapter')?.remove());
}

export async function pause(page: Page, ms = 1500) {
	await page.waitForTimeout(ms);
}

export async function scrollThrough(page: Page, steps = 3) {
	for (let i = 0; i < steps; i++) {
		await page.mouse.wheel(0, 380);
		await page.waitForTimeout(700);
	}
	await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
	await page.waitForTimeout(600);
}

export async function signIn(page: Page, email: string) {
	await page.goto('/login');
	await page.getByLabel('Email').pressSequentially(email, { delay: 40 });
	await page.getByLabel('Password').fill(PASSWORD);
	await page.getByRole('button', { name: 'Sign in' }).click();
	await page.waitForURL((u) => !u.pathname.startsWith('/login'));
}

export async function signOut(page: Page) {
	await page.getByRole('button', { name: 'Sign out' }).click();
	await page.waitForURL(/\/login/);
}

export async function demoPaths() {
	const sql = postgres(walkEnv.OWNER_DATABASE_URL, { max: 1, onnotice: () => {} });
	try {
		const [r] = await sql`select
			(select id from employees where full_name = 'Imran Hossain') as imran,
			(select id from employees where full_name = 'Lamia Parvin') as lamia,
			(select r.id from reviews r join employees e on e.id = r.employee_id where e.full_name = 'Arif Hossain' limit 1) as arif,
			(select id from tickets where subject like 'VPN drops%') as vpn,
			(select id from candidates where full_name = 'Mahmudul Hasan') as mahmudul,
			(select l.id from leave_requests l join employees e on e.id = l.employee_id where e.full_name = 'Imran Hossain' order by l.created_at desc limit 1) as leave`;
		return {
			IMRAN: `/t/demo/employees/${r.imran}`,
			LAMIA: `/t/demo/employees/${r.lamia}`,
			ARIF_REVIEW: `/t/demo/performance/reviews/${r.arif}`,
			VPN_TICKET: `/t/demo/helpdesk/${r.vpn}`,
			MAHMUDUL: `/t/demo/recruitment/candidates/${r.mahmudul}`,
			IMRAN_LEAVE: `/t/demo/approvals/leave/${r.leave}`
		};
	} finally {
		await sql.end();
	}
}

export async function portalStaff(page: Page, role: 'issuer' | 'approver', name: string) {
	Object.assign(process.env, walkEnv);
	const { createStaff } = await import('../../src/lib/server/portal/staff');
	const { closePortalPool } = await import('../../src/lib/server/portal/db');
	const email = `${name.split(' ')[0].toLowerCase()}@vendor.example`;
	let token: string;
	try {
		({ token } = await createStaff({ email, name, roles: [role] }, null));
	} finally {
		await closePortalPool();
	}
	const password = randomBytes(18).toString('base64url');
	await page.goto(`${WALK_PORTAL_URL}/portal/setup/${token}`);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const secret = (await page.getByTestId('totp-secret').textContent())!.trim();
	await page.getByLabel('Password', { exact: true }).fill(password);
	await page.getByLabel('Repeat password').fill(password);
	await page.getByLabel('Authenticator code').fill(hotp(base32Decode(secret), timeStep(new Date())));
	await page.getByRole('button', { name: 'Finish setup' }).click();
	await page.getByTestId('recovery-codes').waitFor();
}
