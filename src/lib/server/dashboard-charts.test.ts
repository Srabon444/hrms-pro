import { describe, expect, it } from 'vitest';
import { dayLabel, lastDays, lastMonths, monthLabel } from './dashboard-charts';

describe('dashboard buckets', () => {
	it('walks months back across a year boundary', () => {
		expect(lastMonths('2026-02-10', 4)).toEqual(['2025-11', '2025-12', '2026-01', '2026-02']);
		expect(lastMonths('2026-12-31', 12)[0]).toBe('2026-01');
	});

	it('walks days back across a leap day and a year boundary', () => {
		expect(lastDays('2028-03-01', 3)).toEqual(['2028-02-28', '2028-02-29', '2028-03-01']);
		expect(lastDays('2027-01-01', 2)).toEqual(['2026-12-31', '2027-01-01']);
	});

	it('labels dates without shifting them by the server time zone', () => {
		expect(monthLabel('2026-01')).toBe('Jan 2026');
		expect(dayLabel('2026-12-31')).toBe('Dec 31');
	});
});
