<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Field from '#lib/components/ui/Field.svelte';

	let { data, form } = $props();

	const notices: Record<string, string> = {
		expired: 'That sign-in step expired. Please sign in again.',
		signedout: 'You have been signed out.'
	};
</script>

<svelte:head><title>Sign in · Licence portal</title></svelte:head>

<section class="panel mx-auto max-w-sm space-y-5">
	<h1 class="text-lg font-semibold text-slate-900">Staff sign in</h1>
	<Alert tone="info" message={data.notice ? notices[data.notice] : null} />
	<Alert message={form?.message} />
	<form method="POST" class="space-y-4">
		<Field
			label="Email"
			name="email"
			type="email"
			autocomplete="username"
			required
			value={form && 'email' in form ? form.email : ''}
		/>
		<Field label="Password" name="password" type="password" autocomplete="current-password" required maxlength={128} />
		<Button type="submit">Continue</Button>
	</form>
</section>
