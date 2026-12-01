<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';

	let { data, form } = $props();
</script>

<svelte:head><title>Confirm · Licence portal</title></svelte:head>

<section class="panel mx-auto max-w-md space-y-4">
	{#if form && 'confirmed' in form}
		<h1 class="text-lg font-semibold text-slate-900">Thank you</h1>
		<p class="text-sm text-slate-600" data-testid="confirm-done">
			{form.confirmed === 'address'
				? 'The new address is confirmed. The server picks it up at its next check-in, within an hour.'
				: 'The restore is confirmed. The restored server keeps the licence from its next check-in, within an hour.'}
		</p>
	{:else if data.confirmation}
		{@const c = data.confirmation}
		<h1 class="text-lg font-semibold text-slate-900">
			{c.kind === 'address' ? 'Confirm the new server address' : 'Confirm the backup restore'}
		</h1>
		<p class="text-sm text-slate-600">
			{#if c.kind === 'address'}
				{c.customer}'s HRMS server now runs at <strong class="break-all">{c.detail}</strong>. Confirm only if you moved
				it there.
			{:else}
				A second copy of {c.customer}'s HRMS server contacted the licence portal. Confirm only if you restored the
				server from a backup and the old server no longer runs.
			{/if}
		</p>
		<Alert message={form?.message} />
		<form method="POST">
			<Button type="submit">Confirm</Button>
		</form>
	{:else}
		<h1 class="text-lg font-semibold text-slate-900">Link not valid</h1>
		<p class="text-sm text-slate-600">This link was already used or has expired. Ask your vendor for a new one.</p>
	{/if}
</section>
