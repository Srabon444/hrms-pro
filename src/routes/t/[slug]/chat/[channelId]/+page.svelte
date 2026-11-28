<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { liveChat } from '#lib/chat-live.ts';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const c = $derived(data.channel);
	const slug = $derived(data.tenant.slug);
	const channelId = $derived(data.channel.id);
	$effect(() => {
		const id = channelId;
		return liveChat(slug, (channel) => channel === id);
	});
	const base = $derived(`/t/${data.tenant.slug}/chat`);
	const others = $derived(data.members.filter((x) => !x.me));
	const when = (d: Date) => new Date(d).toISOString().slice(0, 16).replace('T', ' ');
</script>

<svelte:head><title>{c.name} · Chat · {data.tenant.name}</title></svelte:head>

<a href={base} class="text-sm text-brand-700 hover:underline">← All conversations</a>
<h1 class="mt-1 page-title break-words">{c.name}</h1>
<p class="text-sm text-slate-600">
	{data.memberCount} people{c.synced ? ' · kept in step with HR data' : ''}{c.archived ? ' · archived' : ''}
</p>

<div class="mt-4 max-w-3xl space-y-2">
	<Alert message={form?.message} />
	{#if form && 'done' in form}<Alert tone="info" message={String(form.done)} />{/if}
</div>

<section class="mt-4 max-w-3xl panel" aria-label="Messages">
	{#if data.more && data.oldest}
		<a href={`${base}/${c.id}?before=${data.oldest}`} class="text-sm text-brand-700 hover:underline">Older messages</a>
	{/if}
	{#if data.messages.length}
		<ul class="mt-2 space-y-3">
			{#each data.messages as msg (msg.id)}
				<li data-testid="chat-message" class="text-sm">
					<div class="flex flex-wrap items-baseline gap-2">
						<span class="font-medium break-words">{msg.author}</span>
						<span class="text-xs text-slate-500">{when(msg.at)}</span>
						{#if !msg.mine && msg.body !== null && data.member}
							<form method="POST" action="?/report" class="ml-auto">
								<input type="hidden" name="messageId" value={msg.id} />
								<button class="text-xs text-slate-500 hover:underline">Report</button>
							</form>
						{/if}
					</div>
					{#if msg.body === null}
						<p class="text-slate-500 italic">Message removed.</p>
					{:else}
						<p class="break-words whitespace-pre-wrap">{msg.body}</p>
					{/if}
					{#if msg.mentions.length}
						<p class="text-xs text-slate-500">Mentioned: {msg.mentions.join(', ')}</p>
					{/if}
					{#each msg.files as f (f.id)}
						<a href={`/t/${data.tenant.slug}/files/${f.id}`} class="block text-xs text-brand-700 hover:underline">
							{f.filename}
						</a>
					{/each}
				</li>
			{/each}
		</ul>
	{:else}
		<p class="text-sm text-slate-600">No messages yet.</p>
	{/if}
</section>

{#if data.canWrite}
	<section class="mt-4 max-w-3xl panel" aria-label="Write a message">
		<form method="POST" action="?/send" enctype="multipart/form-data" class="space-y-2">
			<label class="block text-sm">
				<span class="sr-only">Message</span>
				<textarea name="body" required maxlength="4000" rows="3" class="block w-full input"></textarea>
			</label>
			{#if others.length}
				<label class="block text-sm">
					<span class="block text-slate-600">Mention (optional, up to 10)</span>
					<select name="mentions" multiple size="3" class="block w-full input">
						{#each others as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
					</select>
				</label>
			{/if}
			<label class="block text-sm text-slate-700">
				Attach files <span class="text-slate-500">(optional, up to 5)</span>
				<input
					name="files"
					type="file"
					multiple
					accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
					class="mt-1 block w-full text-sm"
				/>
			</label>
			<Button type="submit">Send</Button>
		</form>
	</section>
{:else if !data.member && !c.archived}
	<form method="POST" action="?/join" class="mt-4"><Button type="submit">Join channel</Button></form>
{/if}

{#if data.member}
	<section class="mt-4 max-w-3xl panel" aria-label="Conversation settings">
		<h2 class="section-title">Settings</h2>
		<form method="POST" action="?/mute" class="mt-2 flex items-center gap-2 text-sm">
			<input type="hidden" name="muted" value={data.muted ? '' : 'on'} />
			<Button type="submit" variant="secondary">{data.muted ? 'Unmute' : 'Mute'}</Button>
			<span class="text-slate-600">Muted conversations do not count towards your unread total.</span>
		</form>
		{#if data.canAdd}
			<form method="POST" action="?/add" class="mt-3 space-y-2">
				<label class="block text-sm">
					<span class="block text-slate-600">Add people</span>
					<select name="members" multiple size="4" class="block w-full input">
						{#each data.people as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
					</select>
				</label>
				<Button type="submit" variant="secondary">Add</Button>
			</form>
		{/if}
		{#if data.canLeave}
			<form method="POST" action="?/leave" class="mt-3">
				<Button type="submit" variant="secondary">Leave</Button>
			</form>
		{/if}
		<details class="mt-3 text-sm">
			<summary class="cursor-pointer text-slate-600">People</summary>
			<ul class="mt-1 space-y-0.5">
				{#each data.members as p (p.id)}
					<li class="break-words">{p.name}{p.role === 'admin' ? ' · admin' : ''}</li>
				{/each}
			</ul>
		</details>
	</section>
{/if}
