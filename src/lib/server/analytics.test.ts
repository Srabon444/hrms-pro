import { describe, expect, it } from 'vitest';
import { bandOf, scoreOf, type Facts } from './analytics';

const calm: Facts = {
	tenureMonths: 60,
	monthsSinceRaise: 6,
	lastScore: 400,
	missedTwo: false,
	absences: 0,
	teamMedian: 0,
	managerChanged: false,
	onNotice: false
};

describe('scoreOf', () => {
	it('gives a settled employee no factors', () => {
		expect(scoreOf(calm)).toEqual({ score: 0, factors: [] });
	});

	it('adds each factor at its weight', () => {
		expect(scoreOf({ ...calm, monthsSinceRaise: 19 })).toEqual({ score: 20, factors: ['no_raise'] });
		expect(scoreOf({ ...calm, monthsSinceRaise: 18 }).factors).toEqual([]);
		expect(scoreOf({ ...calm, lastScore: 299 }).score).toBe(20);
		expect(scoreOf({ ...calm, lastScore: 300 }).score).toBe(0);
		expect(scoreOf({ ...calm, lastScore: null }).score).toBe(0);
		expect(scoreOf({ ...calm, missedTwo: true }).score).toBe(10);
		expect(scoreOf({ ...calm, managerChanged: true }).score).toBe(15);
		expect(scoreOf({ ...calm, tenureMonths: 11 }).factors).toEqual(['tenure_under_1y']);
		expect(scoreOf({ ...calm, tenureMonths: 12 })).toEqual({ score: 10, factors: ['tenure_1_2y'] });
		expect(scoreOf({ ...calm, tenureMonths: 24 }).score).toBe(0);
	});

	it('counts absence only above a known team median', () => {
		expect(scoreOf({ ...calm, absences: 2, teamMedian: 1 }).factors).toEqual(['absence']);
		expect(scoreOf({ ...calm, absences: 1, teamMedian: 1 }).factors).toEqual([]);
		expect(scoreOf({ ...calm, absences: 3, teamMedian: null }).factors).toEqual([]);
	});

	it('caps the score at 100', () => {
		const worst = scoreOf({
			tenureMonths: 2,
			monthsSinceRaise: 30,
			lastScore: 100,
			missedTwo: true,
			absences: 9,
			teamMedian: 1,
			managerChanged: true,
			onNotice: true
		});
		expect(worst.score).toBe(100);
		expect(worst.factors).toHaveLength(7);
	});
});

describe('bandOf', () => {
	it('splits scores into high, medium and low', () => {
		expect([60, 59, 30, 29, 0].map(bandOf)).toEqual(['high', 'medium', 'medium', 'low', 'low']);
	});
});
