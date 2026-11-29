<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';

	let { data, form } = $props();
</script>

<svelte:head><title>Audit · Licence portal</title></svelte:head>

<h1 class="page-title">Audit</h1>
<form method="POST" action="?/verify">
	<Button type="submit" variant="secondary">Check the audit chain</Button>
</form>
{#if form && 'broken' in form}
	{#if form.broken === null}
		<Alert tone="info" message="The audit chain is intact." />
	{:else}
		<Alert message="The audit chain is broken at entry {form.broken}. The audit log was changed outside the portal." />
	{/if}
{/if}
<section class="panel overflow-x-auto">
	<table class="w-full text-left text-sm">
		<thead>
			<tr class="text-slate-500">
				<th class="py-2 pr-3 font-medium">#</th>
				<th class="py-2 pr-3 font-medium">When (UTC)</th>
				<th class="py-2 pr-3 font-medium">Staff</th>
				<th class="py-2 pr-3 font-medium">Action</th>
				<th class="py-2 font-medium">Target</th>
			</tr>
		</thead>
		<tbody class="divide-y divide-slate-100">
			{#each data.rows as r (r.id)}
				<tr>
					<td class="py-2 pr-3">{r.id}</td>
					<td class="py-2 pr-3 whitespace-nowrap">{new Date(r.at).toISOString().slice(0, 19).replace('T', ' ')}</td>
					<td class="py-2 pr-3 break-all">{r.email ?? 'system'}</td>
					<td class="py-2 pr-3">{r.action}</td>
					<td class="py-2 font-mono text-xs break-all">{r.target}</td>
				</tr>
			{/each}
		</tbody>
	</table>
</section>
