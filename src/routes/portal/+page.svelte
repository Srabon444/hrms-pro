<script lang="ts">
	let { data } = $props();
</script>

<svelte:head><title>Licence portal · HRMS</title></svelte:head>

<h1 class="page-title">Licence portal</h1>
<section class="panel space-y-2 text-sm text-slate-700">
	<p>Signed in as {data.staff?.name} ({data.staff?.email}).</p>
	<p>Roles: {data.staff?.roles.join(', ')}</p>
</section>
