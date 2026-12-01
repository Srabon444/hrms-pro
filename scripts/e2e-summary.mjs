import { existsSync, readFileSync } from 'node:fs';

const file = process.argv[2] ?? 'e2e-results.json';
if (!existsSync(file)) {
	process.stdout.write(
		`### End-to-end tests\n\nNo report: the run stopped before Playwright finished (see the job log).\n`
	);
	process.exit(0);
}

const report = JSON.parse(readFileSync(file, 'utf8'));
const tests = [];
const walk = (suite, path) => {
	for (const spec of suite.specs ?? [])
		for (const test of spec.tests ?? []) {
			const results = test.results ?? [];
			tests.push({
				title: [...path, spec.title].filter(Boolean).join(' › '),
				file: spec.file,
				line: spec.line,
				project: test.projectName,
				status: test.status,
				ms: results.reduce((sum, r) => sum + (r.duration ?? 0), 0),
				error: results.at(-1)?.error?.message?.split('\n')[0] ?? ''
			});
		}
	for (const child of suite.suites ?? []) walk(child, [...path, child.title]);
};
for (const suite of report.suites ?? []) walk(suite, []);

const s = report.stats ?? {};
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const cell = (text) => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ');
const row = (t) => `| ${cell(t.title)} | \`${t.file}:${t.line}\` | ${t.project} | ${secs(t.ms)} |`;
const out = [
	'### End-to-end tests',
	'',
	'| Passed | Failed | Flaky | Skipped | Duration |',
	'| ---: | ---: | ---: | ---: | ---: |',
	`| ${s.expected ?? 0} | ${s.unexpected ?? 0} | ${s.flaky ?? 0} | ${s.skipped ?? 0} | ${secs(s.duration ?? 0)} |`
];
const failed = tests.filter((t) => t.status === 'unexpected');
if (failed.length)
	out.push(
		'',
		'#### Failed',
		'',
		'| Test | Where | Project | Error |',
		'| --- | --- | --- | --- |',
		...failed.map(
			(t) => `| ${cell(t.title)} | \`${t.file}:${t.line}\` | ${t.project} | ${cell(t.error).slice(0, 200)} |`
		)
	);
const flaky = tests.filter((t) => t.status === 'flaky');
if (flaky.length)
	out.push(
		'',
		'#### Flaky (passed on retry)',
		'',
		'| Test | Where | Project | Time |',
		'| --- | --- | --- | ---: |',
		...flaky.map(row)
	);
out.push(
	'',
	'<details><summary>Slowest 10</summary>',
	'',
	'| Test | Where | Project | Time |',
	'| --- | --- | --- | ---: |',
	...[...tests]
		.sort((a, b) => b.ms - a.ms)
		.slice(0, 10)
		.map(row),
	'',
	'</details>'
);
process.stdout.write(`${out.join('\n')}\n`);
