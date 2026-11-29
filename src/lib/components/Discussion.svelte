<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';

	type Msg = { id: string; body: string | null; at: Date; author: string; canRemove: boolean };
	let {
		discussion,
		form,
		refresh,
		q = '',
		title = 'Discussion'
	}: {
		discussion: { more: boolean; messages: Msg[] } | null;
		form: unknown;
		refresh: string;
		q?: string;
		title?: string;
	} = $props();

	const result = $derived((form ?? {}) as { discussMessage?: string; discussed?: string });
	const when = (d: Date) => new Date(d).toISOString().slice(0, 16).replace('T', ' ');
</script>

{#if discussion}
	<section id="discussion" class="mt-4 panel" aria-label="Discussion">
		<div class="flex flex-wrap items-baseline justify-between gap-2">
			<h2 class="section-title break-words">{title}</h2>
			<a href={refresh} data-sveltekit-reload class="text-sm text-brand-700 hover:underline">Refresh</a>
		</div>
		<div class="mt-2 space-y-2">
			<Alert message={result.discussMessage} />
			{#if result.discussed}<Alert tone="info" message={result.discussed} />{/if}
		</div>
		{#if discussion.more}<p class="mt-2 text-xs text-slate-500">Showing the latest 50 messages.</p>{/if}
		{#if discussion.messages.length}
			<ul class="mt-2 space-y-3">
				{#each discussion.messages as msg (msg.id)}
					<li data-testid="discussion-message" class="text-sm">
						<div class="flex flex-wrap items-baseline gap-2">
							<span class="font-medium break-words">{msg.author}</span>
							<span class="text-xs text-slate-500">{when(msg.at)}</span>
							{#if msg.canRemove}
								<form method="POST" action={`?/discussRemove${q}`} class="ml-auto">
									<input type="hidden" name="messageId" value={msg.id} />
									<button class="text-xs text-red-600 hover:underline">Remove</button>
								</form>
							{/if}
						</div>
						{#if msg.body === null}
							<p class="text-slate-500 italic">Message removed.</p>
						{:else}
							<p class="break-words whitespace-pre-wrap">{msg.body}</p>
						{/if}
					</li>
				{/each}
			</ul>
		{:else}
			<p class="mt-2 text-sm text-slate-600">No messages yet.</p>
		{/if}
		<form method="POST" action={`?/discuss${q}`} class="mt-3 space-y-2">
			<label class="block text-sm">
				<span class="block text-slate-600">Write in the discussion</span>
				<textarea name="body" required maxlength="4000" rows="3" class="block w-full input"></textarea>
			</label>
			<Button type="submit">Post</Button>
		</form>
	</section>
{/if}
