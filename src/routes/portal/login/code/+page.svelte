<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Field from '#lib/components/ui/Field.svelte';

	let { form } = $props();
</script>

<svelte:head><title>Two-factor code · Licence portal</title></svelte:head>

<section class="panel mx-auto max-w-sm space-y-5">
	<h1 class="text-lg font-semibold text-slate-900">Two-factor code</h1>
	<p class="text-sm text-slate-600">
		Enter the 6-digit code from your authenticator app, or one of your recovery codes.
	</p>
	<Alert message={form?.message} />
	<form method="POST" class="space-y-4">
		<Field label="Code" name="code" required autocomplete="one-time-code" maxlength={19} />
		<Button type="submit">Sign in</Button>
	</form>
	<a href="/portal/login" class="block text-sm text-brand-600 hover:underline">Start again</a>
</section>
