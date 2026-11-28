<script lang="ts">
	import Chart from '#lib/components/Chart.svelte';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const base = $derived(`/t/${data.tenant.slug}/analytics`);
	const BAND: Record<string, string> = {
		high: 'bg-red-50 text-red-700',
		medium: 'bg-amber-50 text-amber-800',
		low: 'bg-slate-100 text-slate-700'
	};
</script>

<svelte:head><title>Retention risk · {data.tenant.name}</title></svelte:head>

<h1 class="page-title">Retention risk</h1>

<div class="mt-4 max-w-4xl">
	<Alert
		tone="info"
		message="These scores point to people a manager may want to talk with. Use them to support retention conversations, never to make automated decisions about anyone."
	/>
</div>

<p class="mt-3 text-sm text-slate-600">
	{#if data.computedOn}
		Worked out on {data.computedOn} for {data.total} people. Scores refresh each night.
	{:else}
		No scores yet. They are worked out each night once the module is on.
	{/if}
</p>

{#snippet groups(title: string, first: string, rows: typeof data.departments)}
	<section class="mt-4 max-w-4xl panel" aria-label={title}>
		<h2 class="section-title">{title}</h2>
		{#if rows.length}
			<div class="mt-3 overflow-x-auto">
				<table class="w-full text-left text-sm">
					<thead class="text-slate-500">
						<tr>
							<th class="py-1 pr-3">{first}</th><th class="pr-3">People</th><th class="pr-3">Average</th><th
								class="pr-3"
							>
								High
							</th><th>Medium</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-slate-100">
						{#each rows as g (g.key)}
							<tr data-testid="risk-group">
								<td class="py-1 pr-3 break-words">{g.name}</td><td class="pr-3">{g.people}</td>
								<td class="pr-3">{g.average ?? '—'}</td><td class="pr-3">{g.high ?? '—'}</td><td>{g.medium ?? '—'}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			<p class="mt-2 text-xs text-slate-500">Groups of fewer than 3 people show only their size.</p>
		{:else}
			<p class="mt-2 text-sm text-slate-600">Nothing to show yet.</p>
		{/if}
	</section>
{/snippet}

{@render groups('By department', 'Department', data.departments)}
{@render groups('By team', 'Manager', data.teams)}

<section class="mt-4 max-w-4xl panel" aria-label="People">
	<h2 class="section-title">People</h2>
	{#if data.people}
		<form method="GET" action={base} class="mt-3 flex flex-wrap items-end gap-2">
			<input type="hidden" name="people" value="1" />
			<label class="text-sm">
				<span class="block text-slate-600">Department</span>
				<select name="department" class="input" value={data.department ?? ''}>
					<option value="">All departments</option>
					{#each data.filters as d (d.id)}<option value={d.id}>{d.name}</option>{/each}
				</select>
			</label>
			<Button type="submit" variant="secondary">Show</Button>
			<a href={base} class="text-sm text-brand-700 hover:underline">Hide people</a>
		</form>
		{#if data.people.length}
			<ul class="mt-3 divide-y divide-slate-100 text-sm">
				{#each data.people as p (p.id)}
					<li class="py-2" data-testid="risk-person">
						<div class="flex flex-wrap items-center gap-2">
							<span class="font-medium break-words">{p.name}</span>
							<span class="text-slate-500">({p.code}) · {p.department}{p.manager ? ` · ${p.manager}` : ''}</span>
							<span class={`rounded px-1.5 text-xs ${BAND[p.band]}`}>{p.score} · {p.band}</span>
						</div>
						{#if p.factors.length}
							<ul class="mt-1 list-disc pl-5 text-slate-600">
								{#each p.factors as f (f)}<li>{f}</li>{/each}
							</ul>
						{/if}
					</li>
				{/each}
			</ul>
		{:else}
			<p class="mt-2 text-sm text-slate-600">Nobody to show.</p>
		{/if}
	{:else}
		<p class="mt-2 text-sm text-slate-600">
			Names stay hidden until you ask for them. Opening the list is recorded in the audit log.
		</p>
		<a href={`${base}?people=1`} class="mt-2 inline-block text-sm text-brand-700 hover:underline">Show people</a>
	{/if}
</section>

<section class="mt-4 max-w-4xl panel" aria-label="Headcount forecast">
	<h2 class="section-title">Headcount in 12 months</h2>
	<p class="mt-1 text-sm text-slate-600">
		Today's headcount, plus open roles at the last year's fill rate ({data.forecast.fillRate}%), minus the last year's
		attrition.
	</p>
	{#if data.forecast.rows.length}
		<div class="mt-3">
			<Chart
				labels={data.forecast.rows.map((r) => r.department)}
				data={data.forecast.rows.map((r) => r.forecast)}
				label="Forecast headcount"
			/>
		</div>
		<div class="mt-3 overflow-x-auto">
			<table class="w-full text-left text-sm">
				<thead class="text-slate-500">
					<tr>
						<th class="py-1 pr-3">Department</th><th class="pr-3">Now</th><th class="pr-3">Open roles</th><th
							class="pr-3"
						>
							Attrition
						</th><th>Forecast</th>
					</tr>
				</thead>
				<tbody class="divide-y divide-slate-100">
					{#each data.forecast.rows as r (r.id)}
						<tr data-testid="forecast-row">
							<td class="py-1 pr-3 break-words">{r.department}</td><td class="pr-3">{r.current}</td>
							<td class="pr-3">{r.open}</td><td class="pr-3">{r.attrition}%</td><td>{r.forecast}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{:else}
		<p class="mt-2 text-sm text-slate-600">No employees yet.</p>
	{/if}
</section>
