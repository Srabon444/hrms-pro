import { chromium } from '@playwright/test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const site = fileURLToPath(new URL('../site/', import.meta.url));
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(pathToFileURL(`${site}manual.html`).href, { waitUntil: 'networkidle' });
await page.emulateMedia({ media: 'print', colorScheme: 'light' });
await page.evaluate(() => document.fonts.ready);
await page.pdf({
	path: `${site}hrms-pro-manual.pdf`,
	format: 'A4',
	printBackground: true,
	outline: true,
	tagged: true,
	margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' },
	displayHeaderFooter: true,
	headerTemplate: '<span></span>',
	footerTemplate:
		'<div style="width:100%;font-size:8px;color:#55665f;padding:0 16mm;display:flex;justify-content:space-between"><span>HRMS Pro user manual · © 2026 Md Ashraful Islam. All rights reserved.</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>'
});
await browser.close();
process.stdout.write('site/hrms-pro-manual.pdf written\n');
