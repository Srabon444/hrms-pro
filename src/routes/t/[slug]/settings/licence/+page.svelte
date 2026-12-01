<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const STATE = { active: 'Active', grace: 'In grace period', restricted: 'Restricted' };
	const LEASE = {
		active: 'Activated',
		clone_suspected: 'Another copy of this server uses this licence',
		revoked: 'Revoked by your vendor',
		rebind_required: 'Needs a new activation'
	};
	const l = $derived(data.licence);
</script>

<svelte:head><title>Licence · {data.tenant.name}</title></svelte:head>

<h1 class="page-title">Licence</h1>
<p class="mt-1 max-w-3xl text-sm text-slate-600">What your licence allows, and how many seats are in use.</p>

<div class="mt-4 max-w-3xl space-y-2">
	<Alert message={form?.message} />
	{#if form && 'done' in form && typeof form.done === 'string'}<Alert tone="info" message={form.done} />{/if}
	<Alert message={data.notice} />
</div>

<section class="mt-6 max-w-3xl panel" aria-label="Licence status">
	<h2 class="section-title">Status</h2>
	<dl class="mt-3 grid gap-3 text-sm sm:grid-cols-2">
		<div>
			<dt class="text-slate-600">State</dt>
			<dd class="font-medium" data-testid="licence-state">{STATE[data.state]}</dd>
		</div>
		<div>
			<dt class="text-slate-600">Seats in use</dt>
			<dd>{data.seats}{l ? ` of ${l.seats}` : ''}</dd>
		</div>
		{#if l}
			<div>
				<dt class="text-slate-600">Licensed to</dt>
				<dd>{l.customer}</dd>
			</div>
			<div>
				<dt class="text-slate-600">Plan</dt>
				<dd>{l.plan || l.kind} · version {l.version}</dd>
			</div>
			<div>
				<dt class="text-slate-600">Expires</dt>
				<dd>{l.expires ?? 'Never'}</dd>
			</div>
			<div>
				<dt class="text-slate-600">Modules</dt>
				<dd>{l.modules}</dd>
			</div>
			<div class="sm:col-span-2">
				<dt class="text-slate-600">Features</dt>
				<dd>{l.features.join(', ') || 'None'}</dd>
			</div>
			{#if l.mode === 'online'}
				<div class="sm:col-span-2">
					<dt class="text-slate-600">Online activation</dt>
					<dd data-testid="licence-lease">
						{data.lease
							? `${LEASE[data.lease.status]} · last contact ${data.lease.contact.slice(0, 10)} · lease until ${data.lease.until}`
							: 'Not activated'}
					</dd>
					{#if data.lease?.stale}
						<p class="mt-1 text-sm text-amber-800" data-testid="licence-lease-stale">
							This server has not reached the licence portal for over two days. Check the network and LICENCE_PORTAL_URL
							before the lease ends on {data.lease.until}.
						</p>
					{/if}
				</div>
			{/if}
		{/if}
	</dl>
</section>

{#if data.canInstall}
	<section class="mt-6 max-w-3xl panel" aria-label="Install a licence">
		<h2 class="section-title">Install a licence</h2>
		{#if data.requestCode}
			<p class="mt-1 text-sm text-slate-600">Send this request code to your vendor to get a licence for this server.</p>
			<p class="mt-2 rounded-lg bg-slate-50 p-2 font-mono text-xs break-all" data-testid="request-code">
				{data.requestCode}
			</p>
		{/if}
		<form method="POST" action="?/install" enctype="multipart/form-data" class="mt-3 space-y-3">
			<label class="block text-sm text-slate-700">
				Licence file
				<input name="file" type="file" accept=".lic,.txt,text/plain" class="mt-1 block w-full text-sm" />
			</label>
			<label class="block text-sm text-slate-700">
				Or paste the licence
				<textarea name="licence" rows="4" maxlength={16384} class="input mt-1 block w-full font-mono text-xs"
				></textarea>
			</label>
			<Button type="submit">Install licence</Button>
		</form>
	</section>
	<section class="mt-6 max-w-3xl panel" aria-label="Activate an online licence">
		<h2 class="section-title">Activate an online licence</h2>
		<p class="mt-1 text-sm text-slate-600">
			Enter the activation code from your vendor. The server fetches its licence from the licence portal.
		</p>
		<form method="POST" action="?/activate" class="mt-3 space-y-3">
			<label class="block text-sm text-slate-700">
				Activation code
				<input name="code" required maxlength={100} autocomplete="off" class="input mt-1 block w-full font-mono" />
			</label>
			<Button type="submit">Activate</Button>
		</form>
	</section>
	<section class="mt-6 max-w-3xl panel" aria-label="Move a licence to this server">
		<h2 class="section-title">Move a licence to this server</h2>
		<p class="mt-1 text-sm text-slate-600">
			Moving to a new server? Enter the online licence's id. Its contact gets an email; once they confirm, the page
			shows an activation code to enter above, and the old server loses the licence.
		</p>
		<form method="POST" action="?/move" class="mt-3 space-y-3">
			<label class="block text-sm text-slate-700">
				Licence id
				<input name="licence" required maxlength={36} autocomplete="off" class="input mt-1 block w-full font-mono" />
			</label>
			<Button type="submit" variant="secondary">Ask to move the licence</Button>
		</form>
	</section>
{/if}
