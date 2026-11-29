<script lang="ts">
	import { enhance } from '$app/forms';
	import TermsFields from '#lib/components/portal/TermsFields.svelte';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Field from '#lib/components/ui/Field.svelte';

	let { data, form } = $props();
</script>

<svelte:head><title>Issue a licence · Licence portal</title></svelte:head>

<h1 class="page-title">Issue a licence</h1>
<Alert message={form?.message} />

<form method="POST" class="panel space-y-4" aria-label="Licence terms" use:enhance>
	<label class="block">
		<span class="text-sm font-medium text-slate-700">Customer</span>
		<select name="customerId" required class="mt-1 block w-full input" value={data.customerId}>
			<option value="">Choose a customer</option>
			{#each data.customers as c (c.id)}
				<option value={c.id}>{c.name}</option>
			{/each}
		</select>
	</label>
	<label class="block">
		<span class="text-sm font-medium text-slate-700">Request code</span>
		<textarea name="requestCode" required rows="3" maxlength={4000} class="mt-1 block w-full input font-mono text-xs"
		></textarea>
		<span class="mt-1 block text-xs text-slate-500">From the install's Settings → Licence page or `licence-info`.</span>
	</label>
	<div class="grid gap-3 sm:grid-cols-2">
		<label class="block">
			<span class="text-sm font-medium text-slate-700">Scope</span>
			<select name="scope" class="mt-1 block w-full input">
				<option value="instance">Whole install</option>
				<option value="tenant">One organisation on a host install</option>
			</select>
		</label>
		<Field label="Organisation id" name="tenantId" maxlength={36} help="Tenant licences only." />
	</div>
	<TermsFields terms={data.terms} choices={data.choices} />
	<Button type="submit">Issue licence</Button>
</form>
