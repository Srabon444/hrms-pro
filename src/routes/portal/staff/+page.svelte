<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Field from '#lib/components/ui/Field.svelte';

	let { data, form } = $props();

	const status = (s: (typeof data.staff)[number]) =>
		s.disabledAt
			? 'Disabled'
			: s.pending
				? 'Setup pending'
				: s.lockedUntil && new Date(s.lockedUntil).getTime() > Date.now()
					? 'Locked'
					: 'Active';
</script>

<svelte:head><title>Staff · Licence portal</title></svelte:head>

<h1 class="page-title">Staff</h1>
<Alert message={form?.message} />
{#if form && 'link' in form && form.link}
	<section class="panel space-y-2" data-testid="setup-link">
		<p class="text-sm text-slate-700">
			Send this setup link to {form.email} yourself. It works once, for 24 hours, and is not shown again.
		</p>
		<p class="font-mono text-sm break-all">{form.link}</p>
	</section>
{/if}

<section class="panel space-y-4" aria-label="Add staff">
	<h2 class="section-title">Add staff</h2>
	<form method="POST" action="?/add" class="space-y-3">
		<Field label="Email" name="email" type="email" required maxlength={200} />
		<Field label="Name" name="name" required maxlength={100} />
		<fieldset class="space-y-1">
			<legend class="text-sm font-medium text-slate-700">Roles</legend>
			{#each data.roles as role (role)}
				<label class="flex items-center gap-2 text-sm">
					<input type="checkbox" name="roles" value={role} />
					{role}
				</label>
			{/each}
		</fieldset>
		<Button type="submit">Add and create setup link</Button>
	</form>
</section>

<section class="panel" aria-label="Staff list">
	<ul class="divide-y divide-slate-100 text-sm">
		{#each data.staff as s (s.id)}
			<li class="flex flex-wrap items-center gap-2 py-3" data-testid="staff-row">
				<span class="min-w-0 break-all">
					<span class="font-medium text-slate-900">{s.name}</span>
					<span class="text-slate-500">{s.email}</span>
				</span>
				<span class="text-slate-600">{s.roles.join(', ')}</span>
				<span class="text-slate-500">{status(s)}</span>
				<span class="ml-auto flex gap-2">
					<form method="POST" action="?/reset">
						<input type="hidden" name="id" value={s.id} />
						<input type="hidden" name="email" value={s.email} />
						<Button type="submit" variant="secondary">Reset access</Button>
					</form>
					<form method="POST" action={s.disabledAt ? '?/enable' : '?/disable'}>
						<input type="hidden" name="id" value={s.id} />
						<Button type="submit" variant={s.disabledAt ? 'secondary' : 'danger'}>
							{s.disabledAt ? 'Enable' : 'Disable'}
						</Button>
					</form>
				</span>
			</li>
		{/each}
	</ul>
</section>
