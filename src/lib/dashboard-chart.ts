export type ChartGroup = 'me' | 'team' | 'people' | 'time' | 'hiring' | 'money' | 'work';
export type ChartSeries = { label: string; data: (number | null)[]; line?: true };
export type DashboardChart = {
	id: string;
	group: ChartGroup;
	title: string;
	summary: string;
	href: string;
	kind: 'bar' | 'line';
	horizontal?: true;
	stacked?: true;
	labels: string[];
	series: ChartSeries[];
	unit: 'count' | 'days' | 'hours' | 'percent' | 'money';
	currency?: string;
	kpi?: { value: string; label: string };
	empty: string | null;
};
