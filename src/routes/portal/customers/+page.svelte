<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Field from '#lib/components/ui/Field.svelte';

	let { data, form } = $props();
</script>

<svelte:head><title>Customers · Licence portal</title></svelte:head>

<h1 class="page-title">Customers</h1>
<Alert message={form?.message} />
{#if form && 'added' in form}
	<Alert tone="info" message={`Customer ${form.added} added.`} />
{/if}

{#if data.staff?.roles.includes('issuer')}
	<section class="panel space-y-3" aria-label="Add customer">
		<h2 class="section-title">Add customer</h2>
		<form method="POST" action="?/add" class="space-y-3">
			<Field label="Name" name="name" required maxlength={200} />
			<Field label="Contact" name="contact" maxlength={200} help="Who to send licences to." />
			<Button type="submit">Add customer</Button>
		</form>
	</section>
{/if}

<section class="panel" aria-label="Customer list">
	<ul class="divide-y divide-slate-100 text-sm">
		{#each data.customers as c (c.id)}
			<li class="flex flex-wrap items-center gap-2 py-3" data-testid="customer-row">
				<span class="min-w-0 font-medium break-all text-slate-900">{c.name}</span>
				<span class="min-w-0 break-all text-slate-500">{c.contact}</span>
				<span class="text-slate-500">{c.licences} licences</span>
				{#if data.staff?.roles.includes('issuer')}
					<a class="ml-auto text-brand-600 hover:underline" href="/portal/licences/new?customer={c.id}">
						Issue a licence
					</a>
				{/if}
			</li>
		{:else}
			<li class="py-3 text-slate-500">No customers yet.</li>
		{/each}
	</ul>
</section>
