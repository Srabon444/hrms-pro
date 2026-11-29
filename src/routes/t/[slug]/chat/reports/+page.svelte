<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const when = (d: Date) => new Date(d).toISOString().slice(0, 16).replace('T', ' ');
</script>

<svelte:head><title>Chat reports · {data.tenant.name}</title></svelte:head>

<a href={`/t/${data.tenant.slug}/chat`} class="text-sm text-brand-700 hover:underline">← Chat</a>
<h1 class="mt-1 page-title">Chat reports</h1>
<p class="max-w-3xl text-sm text-slate-600">
	You see only the reported message, not the rest of the conversation. Removing a message hides it for everyone and is
	recorded in the audit log.
</p>

<div class="mt-4 max-w-3xl space-y-2">
	<Alert message={form?.message} />
	{#if form && 'done' in form}<Alert tone="info" message={String(form.done)} />{/if}
</div>

<section class="mt-4 max-w-3xl panel" aria-label="Open reports">
	{#if data.reports.length}
		<ul class="divide-y divide-slate-100">
			{#each data.reports as r (r.id)}
				<li class="py-3 text-sm" data-testid="chat-report">
					<div class="flex flex-wrap items-baseline gap-2">
						<span class="font-medium break-words">{r.author}</span>
						<span class="text-xs text-slate-500">{when(r.at)} · {r.where}{r.private ? ' (private)' : ''}</span>
						<span class="ml-auto text-xs text-slate-500">
							{r.reports}
							{r.reports === 1 ? 'report' : 'reports'} since {when(r.first)}
						</span>
					</div>
					{#if r.removed}
						<p class="text-slate-500 italic">The author already removed this message.</p>
					{:else}
						<p class="break-words whitespace-pre-wrap">{r.body}</p>
					{/if}
					<div class="mt-2 flex flex-wrap gap-2">
						{#if !r.removed}
							<form method="POST" action="?/resolve">
								<input type="hidden" name="messageId" value={r.id} />
								<input type="hidden" name="outcome" value="removed" />
								<Button type="submit">Remove message</Button>
							</form>
						{/if}
						<form method="POST" action="?/resolve">
							<input type="hidden" name="messageId" value={r.id} />
							<input type="hidden" name="outcome" value="dismissed" />
							<Button type="submit" variant="secondary">Dismiss</Button>
						</form>
					</div>
				</li>
			{/each}
		</ul>
	{:else}
		<p class="text-sm text-slate-600">No open reports.</p>
	{/if}
</section>
