<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { liveChat } from '#lib/chat-live.ts';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const slug = $derived(data.tenant.slug);
	$effect(() => liveChat(slug, () => true));
	const base = $derived(`/t/${data.tenant.slug}/chat`);
	const TABS = [
		['all', 'All'],
		['unread', 'Unread'],
		['direct', 'Direct'],
		['channels', 'Channels']
	] as const;
	const KIND: Record<string, string> = {
		dm: 'Direct',
		group: 'Group',
		public: 'Public',
		private: 'Private',
		department: 'Department',
		branch: 'Branch',
		project: 'Project',
		onboarding: 'New joiners'
	};
</script>

<svelte:head><title>Chat · {data.tenant.name}</title></svelte:head>

<h1 class="page-title">Chat</h1>

<div class="mt-4 max-w-3xl space-y-2"><Alert message={form?.message} /></div>

{#if data.canModerate || data.canExport}
	<nav class="mt-3 flex max-w-3xl flex-wrap gap-3 text-sm" aria-label="Chat administration">
		{#if data.canModerate}
			<a href={`${base}/reports`} class="text-brand-700 hover:underline">
				Reports{data.openReports ? ` (${data.openReports})` : ''}
			</a>
		{/if}
		{#if data.canExport}<a href={`${base}/exports`} class="text-brand-700 hover:underline">Compliance export</a>{/if}
	</nav>
{/if}

<nav class="mt-4 flex max-w-3xl flex-wrap gap-3 text-sm" aria-label="Chat filters">
	{#each TABS as [id, label] (id)}
		<a
			href={id === 'all' ? base : `${base}?tab=${id}`}
			aria-current={data.tab === id ? 'page' : undefined}
			class="text-brand-700 hover:underline aria-[current=page]:font-semibold"
		>
			{label}{id === 'unread' && data.unread ? ` (${data.unread})` : ''}
		</a>
	{/each}
</nav>

<section class="mt-4 max-w-3xl panel" aria-label="Conversations">
	<h2 class="section-title">Conversations</h2>
	{#if data.channels.length}
		<ul class="mt-2 divide-y divide-slate-100">
			{#each data.channels as c (c.id)}
				<li data-testid="chat-channel">
					<a href={`${base}/${c.id}`} class="flex flex-wrap items-center gap-2 py-2 text-sm hover:bg-slate-50">
						<span class="min-w-0 font-medium break-words">{c.name}</span>
						<span class="text-xs text-slate-500">{KIND[c.kind] ?? c.kind}</span>
						{#if c.archived}<span class="text-xs text-slate-500">Archived</span>{/if}
						{#if c.muted}<span class="text-xs text-slate-500">Muted</span>{/if}
						{#if c.unread}
							<span class="ml-auto rounded bg-brand-50 px-1.5 text-xs text-brand-700" data-testid="chat-unread">
								{c.unread} new
							</span>
						{/if}
					</a>
				</li>
			{/each}
		</ul>
	{:else}
		<p class="mt-2 text-sm text-slate-600">Nothing here yet.</p>
	{/if}
</section>

{#if data.joinable.length}
	<section class="mt-4 max-w-3xl panel" aria-label="Public channels">
		<h2 class="section-title">Public channels you can open</h2>
		<ul class="mt-2 space-y-1 text-sm">
			{#each data.joinable as c (c.id)}
				<li><a href={`${base}/${c.id}`} class="break-words text-brand-700 hover:underline">{c.name}</a></li>
			{/each}
		</ul>
	</section>
{/if}

<section class="mt-4 max-w-3xl panel" aria-label="New direct message">
	<h2 class="section-title">Message someone</h2>
	<form method="POST" action="?/direct" class="mt-2 flex flex-wrap items-end gap-2">
		<label class="min-w-0 flex-1 text-sm">
			<span class="block text-slate-600">Person</span>
			<select name="membershipId" required class="block w-full input">
				<option value="">Pick a person</option>
				{#each data.people as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
			</select>
		</label>
		<Button type="submit">Open</Button>
	</form>
</section>

<section class="mt-4 max-w-3xl panel" aria-label="New conversation">
	<h2 class="section-title">Start a group or channel</h2>
	<form method="POST" action="?/channel" class="mt-2 space-y-2">
		<label class="block text-sm">
			<span class="block text-slate-600">Kind</span>
			<select name="kind" class="block w-full input">
				<option value="group">Group (only the people you add)</option>
				<option value="private">Private channel</option>
				<option value="public">Public channel (anyone can join)</option>
			</select>
		</label>
		<label class="block text-sm">
			<span class="block text-slate-600">Name</span>
			<input name="name" required maxlength="80" class="block w-full input" />
		</label>
		<label class="block text-sm">
			<span class="block text-slate-600">People (up to 20)</span>
			<select name="members" multiple size="5" class="block w-full input">
				{#each data.people as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
			</select>
		</label>
		<Button type="submit">Create</Button>
	</form>
</section>
