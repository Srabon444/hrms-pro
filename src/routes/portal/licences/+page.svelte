<script lang="ts">
	let { data } = $props();

	const state = (l: (typeof data.licences)[number]) =>
		l.revokedAt
			? 'Revoked'
			: !l.status
				? 'Not issued'
				: l.status === 'pending'
					? 'Waiting for approval'
					: l.payload?.expires_at && Date.parse(l.payload.expires_at) < Date.now()
						? 'Expired'
						: 'Issued';
</script>

<svelte:head><title>Licences · Licence portal</title></svelte:head>

<div class="flex flex-wrap items-center gap-3">
	<h1 class="page-title">Licences</h1>
	{#if data.staff?.roles.includes('issuer')}
		<a href="/portal/licences/new" class="ml-auto text-sm text-brand-600 hover:underline">Issue a licence</a>
	{/if}
</div>

{#if data.pending.length}
	<section class="panel space-y-2" aria-label="Waiting for your approval">
		<h2 class="section-title">Waiting for your approval</h2>
		<ul class="text-sm">
			{#each data.pending as p (`${p.licenceId}:${p.version}`)}
				<li>
					<a class="text-brand-600 hover:underline" href="/portal/licences/{p.licenceId}">
						{p.customer}, version {p.version}
					</a>
				</li>
			{/each}
		</ul>
	</section>
{/if}

<section class="panel" aria-label="Licence list">
	<ul class="divide-y divide-slate-100 text-sm">
		{#each data.licences as l (l.id)}
			<li class="flex flex-wrap items-center gap-2 py-3" data-testid="licence-row">
				<a class="min-w-0 font-medium break-all text-brand-700 hover:underline" href="/portal/licences/{l.id}">
					{l.customer}
				</a>
				<span class="text-slate-600">{l.payload?.kind} · {l.payload?.mode} · {l.scope}</span>
				<span class="text-slate-500">v{l.version} · {l.payload?.seats} seats</span>
				<span class="ml-auto text-slate-700">
					{state(l)}{l.pending && l.status !== 'pending' ? ' · change waiting' : ''}
				</span>
			</li>
		{:else}
			<li class="py-3 text-slate-500">No licences yet.</li>
		{/each}
	</ul>
</section>
