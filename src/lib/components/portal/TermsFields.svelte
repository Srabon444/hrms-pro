<script lang="ts">
	import Field from '#lib/components/ui/Field.svelte';

	type Picked = '*' | string[];
	type Terms = {
		kind: string;
		mode: string;
		plan: string;
		seats: unknown;
		startsOn: string;
		expiresOn: string;
		updatesUntil: string;
		suites: Picked;
		modules: Picked;
		features: string[];
		maxTenants: unknown;
		host: boolean;
		graceDays: unknown;
		leaseDays: unknown;
	};

	let {
		terms,
		choices,
		clockReset = false
	}: {
		terms: Terms;
		choices: { suites: readonly string[]; modules: { id: string; label: string }[]; features: readonly string[] };
		clockReset?: boolean;
	} = $props();

	const has = (picked: Terms['suites'] | Terms['modules'], id: string) =>
		picked === '*' || picked.includes(id as never);
</script>

<div class="grid gap-3 sm:grid-cols-2">
	<label class="block">
		<span class="text-sm font-medium text-slate-700">Kind</span>
		<select name="kind" class="mt-1 block w-full input" value={terms.kind}>
			<option value="trial">Trial</option>
			<option value="subscription">Subscription</option>
			<option value="perpetual">Perpetual</option>
			<option value="sandbox">Sandbox</option>
		</select>
	</label>
	<label class="block">
		<span class="text-sm font-medium text-slate-700">Mode</span>
		<select name="mode" class="mt-1 block w-full input" value={terms.mode}>
			<option value="offline">Offline</option>
			<option value="online">Online</option>
		</select>
	</label>
	<Field label="Plan" name="plan" value={terms.plan} maxlength={100} />
	<Field label="Seats" name="seats" type="number" min={0} required value={terms.seats} />
	<Field label="Starts on" name="startsOn" type="date" required value={terms.startsOn} />
	<Field
		label="Expires on"
		name="expiresOn"
		type="date"
		value={terms.expiresOn}
		help="Leave empty only for an online perpetual licence. Offline licences last at most 12 months."
	/>
	<Field
		label="Updates until"
		name="updatesUntil"
		type="date"
		value={terms.updatesUntil}
		help="Perpetual licences only: the last release date they cover."
	/>
	<Field label="Organisations at most" name="maxTenants" type="number" min={1} value={terms.maxTenants} />
	<Field label="Grace days" name="graceDays" type="number" min={0} max={90} value={terms.graceDays} />
	<Field label="Lease days" name="leaseDays" type="number" min={1} max={365} value={terms.leaseDays} />
</div>
<label class="flex items-center gap-2 text-sm">
	<input type="checkbox" name="host" checked={terms.host} />
	Host install (each organisation needs its own tenant licence)
</label>
<fieldset class="space-y-1">
	<legend class="text-sm font-medium text-slate-700">Suites</legend>
	<label class="flex items-center gap-2 text-sm">
		<input type="checkbox" name="suitesAll" checked={terms.suites === '*'} />
		All suites, including later ones
	</label>
	<div class="grid grid-cols-2 gap-1 sm:grid-cols-3">
		{#each choices.suites as id (id)}
			<label class="flex items-center gap-2 text-sm">
				<input type="checkbox" name="suites" value={id} checked={has(terms.suites, id)} />
				{id}
			</label>
		{/each}
	</div>
</fieldset>
<fieldset class="space-y-1">
	<legend class="text-sm font-medium text-slate-700">Modules</legend>
	<label class="flex items-center gap-2 text-sm">
		<input type="checkbox" name="modulesAll" checked={terms.modules === '*'} />
		All modules, including later ones
	</label>
	<div class="grid gap-1 sm:grid-cols-2">
		{#each choices.modules as m (m.id)}
			<label class="flex items-center gap-2 text-sm">
				<input type="checkbox" name="modules" value={m.id} checked={has(terms.modules, m.id)} />
				{m.label}
			</label>
		{/each}
	</div>
</fieldset>
<fieldset class="space-y-1">
	<legend class="text-sm font-medium text-slate-700">Features</legend>
	<div class="grid grid-cols-2 gap-1 sm:grid-cols-3">
		{#each choices.features as id (id)}
			<label class="flex items-center gap-2 text-sm">
				<input type="checkbox" name="features" value={id} checked={terms.features.includes(id)} />
				{id}
			</label>
		{/each}
	</div>
</fieldset>
{#if clockReset}
	<label class="flex items-center gap-2 text-sm">
		<input type="checkbox" name="clockReset" />
		Reset the install's clock floor to the signing time (needs an approver)
	</label>
{/if}
