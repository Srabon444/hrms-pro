<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Field from '#lib/components/ui/Field.svelte';

	let { data, form } = $props();
</script>

<svelte:head><title>Set up your account · Licence portal</title></svelte:head>

<section class="panel mx-auto max-w-md space-y-5">
	<h1 class="text-lg font-semibold text-slate-900">Set up your account</h1>
	{#if form && 'recoveryCodes' in form && form.recoveryCodes}
		<Alert tone="info" message="Your account is ready. Save these recovery codes now; each works once." />
		<ul data-testid="recovery-codes" class="grid grid-cols-2 gap-2 font-mono text-sm">
			{#each form.recoveryCodes as code (code)}<li>{code}</li>{/each}
		</ul>
		<a href="/portal" data-sveltekit-reload class="inline-block text-sm text-brand-600 hover:underline">
			Continue to the portal
		</a>
	{:else if data.setup}
		<p class="text-sm text-slate-600">
			Signing in as <strong>{data.setup.email}</strong>. Add this key to your authenticator app, then choose a password
			and enter the 6-digit code.
		</p>
		<p data-testid="totp-secret" class="font-mono text-sm break-all">{data.setup.secret}</p>
		<a href={data.setup.uri} class="text-sm text-brand-600 hover:underline">Open in authenticator app</a>
		<Alert message={form?.message} />
		<form method="POST" class="space-y-4">
			<Field
				label="Password"
				name="password"
				type="password"
				required
				minlength={10}
				maxlength={128}
				autocomplete="new-password"
			/>
			<Field
				label="Repeat password"
				name="confirm"
				type="password"
				required
				minlength={10}
				maxlength={128}
				autocomplete="new-password"
			/>
			<Field
				label="Authenticator code"
				name="code"
				inputmode="numeric"
				required
				maxlength={6}
				autocomplete="one-time-code"
			/>
			<Button type="submit">Finish setup</Button>
		</form>
	{:else}
		<Alert message="This setup link has expired. Ask an admin for a new one." />
	{/if}
</section>
