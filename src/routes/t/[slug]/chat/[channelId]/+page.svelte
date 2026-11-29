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
	const q = $derived(data.thread ? `&thread=${data.thread.parent.id}` : '');
	type Msg = (typeof data.messages)[number];
</script>

{#snippet message(msg: Msg, inThread: boolean)}
	<li data-testid="chat-message" class="text-sm">
		<div class="flex flex-wrap items-baseline gap-2">
			<span class="font-medium break-words">{msg.author}</span>
			<span class="text-xs text-slate-500">{when(msg.at)}{msg.edited ? ' · edited' : ''}</span>
			{#if msg.canReport}
				<form method="POST" action={`?/report${q}`} class="ml-auto">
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
		{#if msg.reactions.length}
			<div class="mt-1 flex flex-wrap gap-1" data-testid="chat-reactions">
				{#each msg.reactions as r (r.emoji)}
					<form method="POST" action={`?/react${q}`}>
						<input type="hidden" name="messageId" value={msg.id} />
						<input type="hidden" name="emoji" value={r.emoji} />
						<button
							disabled={!data.canWrite}
							aria-pressed={r.mine}
							aria-label={`${r.emoji} ${r.count}${r.mine ? ', you reacted' : ''}`}
							class="rounded border border-slate-200 px-1.5 text-xs aria-pressed:border-brand-300 aria-pressed:bg-brand-50"
						>
							{r.emoji}
							{r.count}
						</button>
					</form>
				{/each}
			</div>
		{/if}
		<div class="mt-1 flex flex-wrap items-start gap-3 text-xs">
			{#if !inThread && (msg.replies || (data.canWrite && msg.body !== null))}
				<a href={`${base}/${c.id}?thread=${msg.id}`} class="text-brand-700 hover:underline">
					{msg.replies ? `${msg.replies} ${msg.replies === 1 ? 'reply' : 'replies'}` : 'Reply'}
				</a>
			{/if}
			{#if data.canWrite && msg.body !== null}
				<details>
					<summary class="cursor-pointer text-slate-600">React</summary>
					<div class="mt-1 flex flex-wrap gap-1">
						{#each data.emoji as e (e)}
							<form method="POST" action={`?/react${q}`}>
								<input type="hidden" name="messageId" value={msg.id} />
								<input type="hidden" name="emoji" value={e} />
								<button aria-label={`React with ${e}`} class="rounded border border-slate-200 px-1.5">{e}</button>
							</form>
						{/each}
					</div>
				</details>
			{/if}
			{#if msg.canEdit}
				<details>
					<summary class="cursor-pointer text-slate-600">Edit</summary>
					<form method="POST" action={`?/edit${q}`} class="mt-1 space-y-1">
						<input type="hidden" name="messageId" value={msg.id} />
						<label class="block">
							<span class="sr-only">Edit message</span>
							<textarea name="body" required maxlength="4000" rows="2" class="block w-full input">{msg.body}</textarea>
						</label>
						<Button type="submit" variant="secondary">Save</Button>
					</form>
				</details>
			{/if}
			{#if msg.canRemove}
				<form method="POST" action={`?/remove${q}`}>
					<input type="hidden" name="messageId" value={msg.id} />
					<button class="text-slate-500 hover:underline">Remove</button>
				</form>
			{/if}
		</div>
	</li>
{/snippet}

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

{#if data.thread}
	<section class="mt-4 max-w-3xl panel" aria-label="Thread">
		<div class="flex flex-wrap items-baseline justify-between gap-2">
			<h2 class="section-title">Thread</h2>
			<a href={`${base}/${c.id}`} class="text-sm text-brand-700 hover:underline">Back to the conversation</a>
		</div>
		<ul class="mt-2 space-y-3">{@render message(data.thread.parent, true)}</ul>
		{#if data.thread.capped}<p class="mt-2 text-xs text-slate-500">Showing the latest 200 replies.</p>{/if}
		{#if data.thread.replies.length}
			<ul class="mt-3 space-y-3 border-l-2 border-slate-100 pl-3" aria-label="Replies">
				{#each data.thread.replies as r (r.id)}{@render message(r, true)}{/each}
			</ul>
		{:else}
			<p class="mt-3 text-sm text-slate-600">No replies yet.</p>
		{/if}
	</section>
{:else}
	<section class="mt-4 max-w-3xl panel" aria-label="Messages">
		{#if data.more && data.oldest}
			<a href={`${base}/${c.id}?before=${data.oldest}`} class="text-sm text-brand-700 hover:underline">
				Older messages
			</a>
		{/if}
		{#if data.messages.length}
			<ul class="mt-2 space-y-3">
				{#each data.messages as msg (msg.id)}{@render message(msg, false)}{/each}
			</ul>
		{:else}
			<p class="text-sm text-slate-600">No messages yet.</p>
		{/if}
	</section>
{/if}

{#if data.canWrite && data.thread?.parent.body !== null}
	<section class="mt-4 max-w-3xl panel" aria-label={data.thread ? 'Write a reply' : 'Write a message'}>
		<form method="POST" action={`?/send${q}`} enctype="multipart/form-data" class="space-y-2">
			{#if data.thread}<input type="hidden" name="parent" value={data.thread.parent.id} />{/if}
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
			<Button type="submit">{data.thread ? 'Reply' : 'Send'}</Button>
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
