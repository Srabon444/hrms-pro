<script lang="ts">
	import Chart from '#lib/components/Chart.svelte';
	import Card from '#lib/components/ui/Card.svelte';
	import { money } from '#lib/money.ts';
	import type { DashboardChart } from '#lib/dashboard-chart.ts';

	let { chart, base }: { chart: DashboardChart; base: string } = $props();

	const format = $derived((n: number) => {
		const shown = n.toLocaleString('en', { maximumFractionDigits: 1 });
		if (chart.unit === 'percent') return `${shown}%`;
		if (chart.unit === 'hours') return `${shown} h`;
		if (chart.unit === 'money') return money(Math.round(n * 100), chart.currency ?? '');
		return shown;
	});
	const height = $derived(
		chart.horizontal ? Math.max(120, chart.labels.length * 34 + (chart.series.length > 1 ? 70 : 40)) : 220
	);
</script>

<Card title={chart.title} href={`${base}/${chart.href}`}>
	<div data-testid={`chart-${chart.id}`}>
		{#if chart.kpi}
			<p class="mb-1">
				<span class="text-2xl font-semibold text-slate-900">{chart.kpi.value}</span>
				<span class="text-slate-500">{chart.kpi.label}</span>
			</p>
		{/if}
		{#if chart.empty}
			<p class="text-slate-600">{chart.empty}</p>
		{:else}
			{#if chart.summary}<p class="text-slate-600">{chart.summary}</p>{/if}
			<div class="mt-3">
				<Chart
					type={chart.kind}
					labels={chart.labels}
					series={chart.series}
					horizontal={chart.horizontal}
					stacked={chart.stacked}
					{height}
					{format}
					integer={chart.unit === 'count'}
					alt={`${chart.title}. ${chart.summary}`}
				/>
			</div>
			<details class="mt-3">
				<summary class="cursor-pointer text-brand-700">Show as table</summary>
				<div class="mt-2 max-h-64 overflow-auto">
					<table class="w-full text-left text-sm">
						<thead class="text-slate-500">
							<tr>
								<th class="py-1 pr-3 font-normal"></th>
								{#each chart.series as s (s.label)}<th class="py-1 pr-3 text-right font-normal">{s.label}</th>{/each}
							</tr>
						</thead>
						<tbody>
							{#each chart.labels as l, i (i)}
								<tr class="border-t border-slate-100">
									<th class="py-1 pr-3 font-normal">{l}</th>
									{#each chart.series as s (s.label)}
										<td class="py-1 pr-3 text-right tabular-nums">{s.data[i] === null ? '—' : format(s.data[i]!)}</td>
									{/each}
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			</details>
		{/if}
	</div>
</Card>
