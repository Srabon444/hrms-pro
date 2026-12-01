<script lang="ts">
	import { enhance } from '$app/forms';
	import TermsFields from '#lib/components/portal/TermsFields.svelte';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';

	let { data, form } = $props();
	const l = $derived(data.licence);
	const me = $derived(data.staff!);
	const can = (role: 'issuer' | 'approver') => me.roles.includes(role);
	const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : 'never');
</script>

<svelte:head><title>{l.customer} · Licence portal</title></svelte:head>

<h1 class="page-title break-all">{l.customer}</h1>
<Alert message={form?.message} />
<Alert tone="info" message={form && 'done' in form ? form.done : null} />

<section class="panel space-y-1 text-sm text-slate-700" aria-label="Licence">
	<p>Licence id <span class="font-mono break-all">{l.id}</span></p>
	<p>
		{l.scope === 'instance' ? 'Whole install' : 'One organisation'}
		<span class="font-mono break-all">{l.instanceId}</span>
		{#if l.tenantId}<span class="font-mono break-all">· {l.tenantId}</span>{/if}
	</p>
	{#if l.movedFrom}<p>
			Moved by the licence contact from <a
				class="font-mono break-all text-brand-600 hover:underline"
				href="/portal/licences/{l.movedFrom}"
			>
				{l.movedFrom}
			</a>
		</p>{/if}
	{#if l.revokedAt}<p class="font-medium text-red-700" data-testid="revoked">
			Revoked on {day(String(l.revokedAt))}
		</p>{/if}
</section>

<section class="panel" aria-label="Versions">
	<h2 class="section-title">Versions</h2>
	<ul class="divide-y divide-slate-100 text-sm">
		{#each l.versions as v (v.version)}
			<li class="space-y-1 py-3" data-testid="version-row">
				<p class="flex flex-wrap gap-2">
					<span class="font-medium text-slate-900">Version {v.version}</span>
					<span>{v.status === 'pending' ? 'Waiting for approval' : v.status === 'signed' ? 'Signed' : 'Rejected'}</span>
					<span class="text-slate-600">{v.payload.kind} · {v.payload.mode} · {v.payload.seats} seats</span>
					<span class="text-slate-600">{day(v.payload.starts_at)} to {day(v.payload.expires_at)}</span>
				</p>
				<p class="text-slate-500">
					Requested by {v.requester}{v.decider
						? `, ${v.status === 'rejected' ? 'rejected' : 'signed'} by ${v.decider}`
						: ''}
					{#if v.request}· install had {v.request.seats} seats, {v.request.tenants} organisations, release {v.request
							.released_on}{/if}
				</p>
				{#if v.status === 'signed' && !l.revokedAt}
					<a class="text-brand-600 hover:underline" href="/portal/licences/{l.id}/v/{v.version}" download>
						Download version {v.version}
					</a>
				{/if}
				{#if v.status === 'pending' && !l.revokedAt}
					<div class="flex flex-wrap gap-2">
						{#if can('approver') && v.requestedBy !== me.id}
							<form method="POST" action="?/approve" use:enhance>
								<input type="hidden" name="version" value={v.version} />
								<Button type="submit">Approve and sign</Button>
							</form>
						{/if}
						{#if can('approver') || v.requestedBy === me.id}
							<form method="POST" action="?/reject" use:enhance>
								<input type="hidden" name="version" value={v.version} />
								<Button type="submit" variant="secondary">Reject</Button>
							</form>
						{/if}
					</div>
				{/if}
			</li>
		{/each}
	</ul>
</section>

{#if data.online}
	<section class="panel space-y-3" aria-label="Online activation">
		<h2 class="section-title">Online activation</h2>
		{#if form && 'code' in form && form.code}
			<p class="text-sm text-slate-700">Send this code to the customer. It works once, within 7 days.</p>
			<p class="rounded-lg bg-slate-50 p-2 font-mono text-sm break-all" data-testid="activation-code">{form.code}</p>
		{/if}
		{#if !l.revokedAt && can('issuer')}
			<form method="POST" action="?/activationCode" use:enhance>
				<Button type="submit" variant="secondary">Create activation code</Button>
			</form>
		{/if}
		<ul class="divide-y divide-slate-100 text-sm">
			{#each data.activations as a (a.id)}
				<li class="py-2" data-testid="activation-row">
					<span class="font-medium text-slate-900">
						{a.revokedAt
							? 'Replaced'
							: a.activatedAt
								? 'Active'
								: new Date(a.expiresAt) < new Date()
									? 'Expired'
									: 'Not used yet'}
					</span>
					<span class="text-slate-600">· created {day(String(a.createdAt))}</span>
					{#if a.activatedAt}
						<span class="break-all text-slate-600">
							· activated {day(String(a.activatedAt))} by {a.appUrl} ({a.appVersion}), lease {a.seq}
						</span>
					{/if}
					{#if a.lastSeenAt}
						<span class="text-slate-600">
							· last seen {day(String(a.lastSeenAt))}{a.lastSeats === null ? '' : `, ${a.lastSeats} seats`}
						</span>
					{/if}
					{#if a.cloneUntil}
						<span class="font-medium text-amber-800" data-testid="activation-clone">
							· Clone suspected until {day(String(a.cloneUntil))}{a.restoreConfirmedAt ? ', restore confirmed' : ''}
						</span>
					{/if}
					{#if a.pendingUrl && a.rebindSince}
						<span class="font-medium break-all text-amber-800" data-testid="activation-moved">
							· New address {a.pendingUrl} since {day(String(a.rebindSince))}, not confirmed
						</span>
					{/if}
					{#if !l.revokedAt && !a.revokedAt && can('issuer') && (a.pendingUrl || (a.cloneUntil && !a.restoreConfirmedAt))}
						<form method="POST" action="?/confirmation" class="mt-2" use:enhance>
							<input type="hidden" name="activation" value={a.id} />
							<input type="hidden" name="kind" value={a.pendingUrl ? 'address' : 'restore'} />
							<Button type="submit" variant="secondary">
								{a.pendingUrl
									? 'Email the contact to confirm the new address'
									: 'Email the contact to confirm a restore'}
							</Button>
						</form>
					{/if}
				</li>
			{/each}
		</ul>
	</section>
{/if}

{#if !l.revokedAt && can('issuer') && data.terms}
	<form method="POST" action="?/revise" class="panel space-y-4" aria-label="New version" use:enhance>
		<h2 class="section-title">Renew or change</h2>
		<label class="block">
			<span class="text-sm font-medium text-slate-700">Request code</span>
			<textarea name="requestCode" rows="2" maxlength={4000} class="mt-1 block w-full input font-mono text-xs"
			></textarea>
			<span class="mt-1 block text-xs text-slate-500">Optional: a fresh code from the same install.</span>
		</label>
		<TermsFields terms={data.terms} choices={data.choices} clockReset={l.scope === 'instance'} />
		<Button type="submit">Issue new version</Button>
	</form>
{/if}

{#if !l.revokedAt && (can('issuer') || can('approver'))}
	<form method="POST" action="?/revoke" class="panel space-y-2" aria-label="Revoke" use:enhance>
		<p class="text-sm text-slate-700">
			Revoking stops new versions and downloads. An offline install keeps its file until it expires.
		</p>
		<Button type="submit" variant="danger">Revoke licence</Button>
	</form>
{/if}
