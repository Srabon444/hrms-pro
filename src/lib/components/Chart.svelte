<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import type { Chart as ChartJs, ChartDataset } from 'chart.js';

	type Series = { label: string; data: (number | null)[]; line?: boolean };
	const SINGLE = '#1f6f5c';
	const PALETTE = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'];
	const INK = '#64748b';
	const GRID = '#e2e8f0';

	let {
		type = 'bar',
		labels,
		data = [],
		label = '',
		series,
		horizontal = false,
		stacked = false,
		height = 300,
		format = (n: number) => n.toLocaleString('en'),
		alt = '',
		integer = false
	}: {
		type?: 'bar' | 'line';
		labels: string[];
		data?: number[];
		label?: string;
		series?: Series[];
		horizontal?: boolean;
		stacked?: boolean;
		height?: number;
		format?: (n: number) => string;
		alt?: string;
		integer?: boolean;
	} = $props();

	let canvas: HTMLCanvasElement;
	let chart: ChartJs | undefined;
	let gone = false;

	const datasets = (): ChartDataset[] => {
		const list = series ?? [{ label, data }];
		return list.map((s, i) => {
			const colour = list.length === 1 ? SINGLE : PALETTE[i % PALETTE.length];
			return s.line || type === 'line'
				? {
						type: 'line',
						label: s.label,
						data: s.data,
						borderColor: colour,
						backgroundColor: colour,
						borderWidth: 2,
						pointRadius: 0,
						pointHitRadius: 12,
						pointHoverRadius: 5,
						spanGaps: true,
						tension: 0.25
					}
				: {
						type: 'bar',
						label: s.label,
						data: s.data,
						backgroundColor: colour,
						borderColor: '#ffffff',
						borderWidth: stacked ? { right: horizontal ? 2 : 0, top: horizontal ? 0 : 2 } : 0,
						borderRadius: stacked ? 0 : 4,
						borderSkipped: 'start',
						maxBarThickness: 28
					};
		});
	};

	onMount(async () => {
		const { Chart, registerables } = await import('chart.js');
		if (gone) return;
		Chart.register(...registerables);
		const value = {
			grid: { color: GRID },
			border: { display: false },
			ticks: { color: INK, precision: integer ? 0 : undefined, callback: (v: string | number) => format(Number(v)) },
			stacked,
			beginAtZero: true
		};
		const category = { grid: { display: false }, ticks: { color: INK, autoSkip: true, maxRotation: 0 }, stacked };
		chart = new Chart(canvas, {
			type,
			data: { labels, datasets: datasets() as never },
			options: {
				responsive: true,
				maintainAspectRatio: false,
				indexAxis: horizontal ? 'y' : 'x',
				interaction: { mode: 'index', intersect: false, axis: horizontal ? 'y' : 'x' },
				plugins: {
					legend: { display: (series?.length ?? 1) > 1, labels: { color: INK, boxWidth: 12, boxHeight: 12 } },
					tooltip: {
						callbacks: {
							label: (c) =>
								`${c.dataset.label}: ${c.parsed[horizontal ? 'x' : 'y'] === null ? '—' : format(Number(c.parsed[horizontal ? 'x' : 'y']))}`
						}
					}
				},
				scales: horizontal ? { x: value, y: category } : { x: category, y: value }
			}
		});
	});

	$effect(() => {
		const next = datasets();
		if (!chart) return;
		chart.data.labels = labels;
		chart.data.datasets = next as never;
		chart.update();
	});

	onDestroy(() => {
		gone = true;
		chart?.destroy();
	});
</script>

<!-- Chart.js responsive sizing reads the canvas's containing block; the app shell's
     display:contents wrapper collapses that box to 0x0 without this explicit size. -->
<div style="position: relative; height: {height}px;" role="img" aria-label={alt || label}>
	<canvas bind:this={canvas} aria-hidden="true"></canvas>
</div>
