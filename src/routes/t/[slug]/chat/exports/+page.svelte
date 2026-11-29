<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const base = $derived(`/t/${data.tenant.slug}/chat/exports`);
	const STATUS: Record<string, string> = {
		pending: 'Waiting for a second approver',
		approved: 'Approved',
		rejected: 'Rejected',
		expired: 'Expired'
	};
</script>

<svelte:head><title>Chat compliance export · {data.tenant.name}</title></svelte:head>

<a href={`/t/${data.tenant.slug}/chat`} class="text-sm text-brand-700 hover:underline">← Chat</a>
<h1 class="mt-1 page-title">Chat compliance export</h1>
<p class="max-w-3xl text-sm text-slate-600">
	Exports every message the chosen people wrote in the period, including direct messages, private channels, edits and
	removed messages. Another person with export access must approve each request. The approved file can be downloaded by
	the person who asked for it for 7 days, and every step is recorded in the audit log.
</p>

<div class="mt-4 max-w-3xl space-y-2">
	<Alert message={form?.message} />
	{#if form && 'done' in form}<Alert tone="info" message={String(form.done)} />{/if}
</div>

<section class="mt-4 max-w-3xl panel" aria-label="Ask for an export">
	<h2 class="section-title">Ask for an export</h2>
	<form method="POST" action="?/request" class="mt-2 space-y-2">
		<label class="block text-sm">
			<span class="block text-slate-600">Reason (10 to 500 characters)</span>
			<textarea name="reason" required minlength="10" maxlength="500" rows="3" class="block w-full input"></textarea>
		</label>
		<label class="block text-sm">
			<span class="block text-slate-600">People (up to 50)</span>
			<select name="people" multiple required size="6" class="block w-full input">
				{#each data.people as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
			</select>
		</label>
		<div class="grid gap-2 sm:grid-cols-2">
			<label class="block text-sm">
				<span class="block text-slate-600">From</span>
				<input name="from" type="date" required max={data.today} class="block w-full input" />
			</label>
			<label class="block text-sm">
				<span class="block text-slate-600">To</span>
				<input name="to" type="date" required class="block w-full input" />
			</label>
		</div>
		<Button type="submit">Ask for approval</Button>
	</form>
</section>

<section class="mt-4 max-w-3xl panel" aria-label="Exports">
	<h2 class="section-title">Requests</h2>
	{#if data.exports.length}
		<ul class="mt-2 divide-y divide-slate-100">
			{#each data.exports as x (x.id)}
				<li class="py-3 text-sm" data-testid="chat-export">
					<p class="font-medium break-words">{x.requester} · {x.from} to {x.to}</p>
					<p class="text-xs text-slate-500">{STATUS[x.status] ?? x.status}</p>
					<p class="mt-1 break-words whitespace-pre-wrap">{x.reason}</p>
					<p class="mt-1 text-xs break-words text-slate-600">People: {x.people.join(', ')}</p>
					<div class="mt-2 flex flex-wrap gap-2">
						{#if x.canDecide}
							<form method="POST" action="?/approve">
								<input type="hidden" name="id" value={x.id} />
								<Button type="submit">Approve</Button>
							</form>
							<form method="POST" action="?/reject">
								<input type="hidden" name="id" value={x.id} />
								<Button type="submit" variant="secondary">Reject</Button>
							</form>
						{/if}
						{#if x.canDownload}
							<a href={`${base}/${x.id}/file`} class="text-brand-700 hover:underline" data-sveltekit-reload>
								Download CSV
							</a>
						{/if}
					</div>
				</li>
			{/each}
		</ul>
	{:else}
		<p class="mt-2 text-sm text-slate-600">No exports yet.</p>
	{/if}
</section>
