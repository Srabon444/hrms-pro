<script lang="ts">
	let { data, children } = $props();
</script>

<div class="min-h-screen bg-slate-50">
	<header class="border-b border-slate-200 bg-white">
		<div class="mx-auto flex max-w-4xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
			<a href="/portal" class="font-semibold text-brand-700 no-underline">Licence portal</a>
			{#if data.staff}
				<nav aria-label="Portal" class="flex flex-wrap gap-3 text-sm">
					<a href="/portal/licences" class="text-brand-600 hover:underline">Licences</a>
					<a href="/portal/customers" class="text-brand-600 hover:underline">Customers</a>
					{#if data.staff.roles.includes('admin')}
						<a href="/portal/staff" class="text-brand-600 hover:underline">Staff</a>
						<a href="/portal/audit" class="text-brand-600 hover:underline">Audit</a>
					{/if}
				</nav>
				<form method="POST" action="/portal/logout" class="ml-auto">
					<button type="submit" class="text-sm text-slate-600 hover:underline">Sign out</button>
				</form>
			{/if}
		</div>
	</header>
	<main class="mx-auto max-w-4xl space-y-6 px-4 py-8">
		{@render children()}
	</main>
</div>
