export const taka = (poisha: number) => (poisha / 100).toFixed(2);

export const CURRENCIES = {
	BDT: '৳',
	USD: '$',
	EUR: '€',
	GBP: '£',
	INR: '',
	PKR: '',
	AED: '',
	SAR: '',
	SGD: '',
	MYR: '',
	CAD: '',
	AUD: '',
	LKR: '',
	NPR: ''
} as const;

export type Currency = keyof typeof CURRENCIES;

export const unit = (code: string) => CURRENCIES[code as Currency] || code;

const LAKH_GROUPED = new Set(['BDT', 'INR', 'NPR', 'PKR']);
const twoDecimals = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
const lakhs = new Intl.NumberFormat('en-IN', twoDecimals);
const thousands = new Intl.NumberFormat('en-US', twoDecimals);

export const grouped = (poisha: number, code: string) =>
	(LAKH_GROUPED.has(code) ? lakhs : thousands).format(poisha / 100);

export const money = (poisha: number, code: string) =>
	`${CURRENCIES[code as Currency] || `${code} `}${grouped(poisha, code)}`;

export const shownCell = (cell: string | number | null | undefined, isMoney: boolean | undefined, code: string) =>
	isMoney && cell ? grouped(Math.round(Number(cell) * 100), code) : (cell ?? null);

export const poishaOf = (amount: string) => {
	const [whole, fraction = ''] = amount.split('.');
	return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
};

export const employeeShare = (unitCost: number, subsidyPct: number) =>
	Math.round((unitCost * (100 - subsidyPct)) / 100);

export const mealCharge = (ate: boolean, guests: number, unitCost: number, subsidyPct: number) =>
	(ate ? employeeShare(unitCost, subsidyPct) : 0) + guests * unitCost;

export const instalmentPlan = (amount: number, count: number) => {
	const each = Math.floor(amount / count / 100) * 100;
	return Array.from({ length: count }, (_, i) => (i === count - 1 ? amount - each * (count - 1) : each));
};
