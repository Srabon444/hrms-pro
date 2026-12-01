import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const html = readFileSync('site/manual.html', 'utf8');
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

describe('user manual page', () => {
	it('has unique ids', () => {
		expect(ids.length - new Set(ids).size).toBe(0);
	});

	it('resolves every in-page link', () => {
		const targets = [...html.matchAll(/href="#([^"]*)"/g)].map((m) => m[1]);
		expect(targets.length).toBeGreaterThan(100);
		expect(targets.filter((t) => !ids.includes(t))).toEqual([]);
	});

	it('has both setup parts and every role chapter', () => {
		for (const id of ['start', 'prod', 'local', 'admin', 'hr', 'pay', 'mgr', 'emp']) expect(ids).toContain(id);
	});

	it('ships the PDF it links to', () => {
		expect(html).toContain('href="hrms-pro-manual.pdf"');
		expect(existsSync('site/hrms-pro-manual.pdf')).toBe(true);
	});

	it('is linked from the system design page', () => {
		expect(readFileSync('site/index.html', 'utf8')).toContain('href="manual.html"');
	});
});
