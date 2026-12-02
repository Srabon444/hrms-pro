import http from 'k6/http';
import { check, fail } from 'k6';
import { Trend } from 'k6/metrics';

const BASES = (__ENV.BASE_URL || 'http://localhost:4180').split(',');
const BASE = BASES[0];
const PASSWORD = __ENV.LOAD_PASSWORD;
const MODE = __ENV.MODE || 'mix';
const RATE = Number(__ENV.RATE || 20);
const DURATION = __ENV.DURATION || '60s';
const USERS = Number(__ENV.USERS || 100);
const T = '/t/demo';

const ALL_FLOWS = [
	['home', 24, 'staff', () => `${T}`],
	['leave', 12, 'staff', () => `${T}/leave`],
	['attendance', 12, 'staff', () => `${T}/attendance`],
	['search', 10, 'staff', () => `${T}/search?q=${pick(['load', 'tester', 'nimbus', 'casual', '0042'])}`],
	['ics', 8, 'feed', null],
	['me', 6, 'staff', () => `${T}/me`],
	['reports', 10, 'admin', () => `${T}/reports/${pick(['headcount', 'attendance', 'leave', 'payroll'])}`],
	['exports', 5, 'admin', () => pick([`${T}/employees/export`, `${T}/reports/attendance/export?format=csv`])],
	['payroll', 5, 'admin', () => `${T}/payroll`],
	['signin', 8, 'none', null]
];
const FLOWS = __ENV.FLOW ? ALL_FLOWS.filter((f) => __ENV.FLOW.split(',').includes(f[0])) : ALL_FLOWS;
const TOTAL = FLOWS.reduce((n, f) => n + f[1], 0);
const payrollRun = new Trend('payroll_run', true);

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const email = (i) => `load${String(i + 1).padStart(4, '0')}@demo.local`;
const form = (o) =>
	Object.entries(o)
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
		.join('&');
const post = { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, accept: 'text/html' };

function signIn(address, tags = { flow: 'signin' }, base = BASE) {
	const res = http.post(`${base}/login`, form({ email: address, password: PASSWORD, next: T }), {
		headers: post,
		redirects: 0,
		tags
	});
	const ok = check(res, { 'signed in': (r) => r.status === 303 && Object.keys(r.cookies).length > 0 });
	if (!ok) return null;
	return Object.entries(res.cookies)
		.filter(([, list]) => list[0].value)
		.map(([name, list]) => `${name}=${list[0].value}`)
		.join('; ');
}

const flowThresholds = Object.fromEntries(
	FLOWS.flatMap(([name]) => [
		[`http_req_duration{flow:${name}}`, ['max>=0']],
		[`http_reqs{flow:${name}}`, ['count>=0']]
	])
);

export const options = {
	setupTimeout: '300s',
	summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
	discardResponseBodies: false,
	thresholds: { http_req_failed: ['rate<1'], payroll_run: ['p(95)<600000'], ...flowThresholds },
	scenarios:
		MODE === 'payroll'
			? {
					payroll: { executor: 'per-vu-iterations', vus: 1, iterations: Number(__ENV.ITERATIONS || 3), exec: 'payroll' }
				}
			: {
					mix: {
						executor: 'constant-arrival-rate',
						rate: RATE,
						timeUnit: '1s',
						duration: DURATION,
						preAllocatedVUs: Math.min(RATE * 2, 2000),
						maxVUs: 4000,
						gracefulStop: '30s'
					}
				}
};

export function setup() {
	if (!PASSWORD) fail('Set LOAD_PASSWORD to the password prepare.ts used.');
	const admin = ['owner@demo.local'].map((a) => signIn(a, { flow: 'setup' }));
	if (MODE === 'payroll') return { payroll: signIn('payroll@demo.local', { flow: 'setup' }), finance: admin[0] };
	const staff = [];
	const feeds = [];
	for (let i = 0; i < USERS; i++) {
		const cookie = signIn(email(i), { flow: 'setup' });
		if (!cookie) fail(`could not sign in ${email(i)}`);
		staff.push(cookie);
		if (i < 50) {
			const res = http.post(`${BASE}${T}/calendar?/issueFeed`, '', {
				headers: { ...post, cookie, 'x-sveltekit-action': 'true', accept: 'application/json' },
				tags: { flow: 'setup' }
			});
			const m = /\/ical\/([A-Za-z0-9_-]+\.ics)/.exec(res.body || '');
			if (m) feeds.push(`/ical/${m[1]}`);
		}
	}
	if (!admin.every(Boolean)) fail('admin sign-in failed');
	if (!feeds.length) fail('no calendar feed issued; is the calendar module on?');
	return { staff, admin, feeds };
}

function choose() {
	let r = Math.random() * TOTAL;
	for (const f of FLOWS) if ((r -= f[1]) < 0) return f;
	return FLOWS[0];
}

export default function (data) {
	const [name, , who, path] = choose();
	const tags = { flow: name };
	const base = pick(BASES);
	let res;
	if (name === 'signin') {
		check(signIn(email(Math.floor(Math.random() * USERS)), tags, base), { 'sign-in session': (c) => !!c });
		return;
	}
	if (name === 'ics') res = http.get(`${base}${pick(data.feeds)}`, { tags });
	else {
		const cookie = pick(who === 'admin' ? data.admin : data.staff);
		res = http.get(`${base}${path()}`, { headers: { cookie }, redirects: 0, tags });
	}
	check(res, { [`${name} 200`]: (r) => r.status === 200 });
}

export function payroll(data) {
	const period = new Date().toISOString().slice(0, 7);
	const action = (name, body) =>
		http.post(`${BASE}${T}/payroll?/${name}`, form(body), {
			headers: { ...post, cookie: data.payroll, 'x-sveltekit-action': 'true', accept: 'application/json' },
			tags: { flow: `payroll_${name}` },
			timeout: '600s'
		});
	const started = action('start', { period, runType: 'regular' });
	payrollRun.add(started.timings.duration);
	check(started, { 'payroll computed': (r) => r.status === 200 && r.json('type') === 'success' });
	const page = http.get(`${BASE}${T}/payroll?period=${period}`, { headers: { cookie: data.payroll } });
	const run = /name="runId" value="([0-9a-f-]{36})"/.exec(page.body || '');
	if (!run) fail('could not find the new run id on the payroll page');
	check(action('void', { runId: run[1] }), { 'payroll voided': (r) => r.status === 200 });
}

export function handleSummary(data) {
	const out = __ENV.OUT;
	const flows = {};
	for (const [name] of FLOWS) {
		const m = data.metrics[`http_req_duration{flow:${name}}`];
		if (m && m.values.count !== 0) flows[name] = m.values;
	}
	const summary = {
		mode: MODE,
		rate: RATE,
		duration: DURATION,
		requests: data.metrics.http_reqs?.values,
		failed: data.metrics.http_req_failed?.values,
		checks: data.metrics.checks?.values,
		duration_all: data.metrics.http_req_duration?.values,
		dropped: data.metrics.dropped_iterations?.values,
		vus_max: data.metrics.vus_max?.values,
		payroll_run: data.metrics.payroll_run?.values,
		failing_checks: Object.fromEntries(
			(data.root_group.checks || []).filter((c) => c.fails).map((c) => [c.name, c.fails])
		),
		counts: Object.fromEntries(
			FLOWS.map(([name]) => [name, data.metrics[`http_reqs{flow:${name}}`]?.values.count ?? 0])
		),
		flows
	};
	const text = JSON.stringify(summary, null, 2);
	return out ? { [out]: text, stdout: `${text}\n` } : { stdout: `${text}\n` };
}
