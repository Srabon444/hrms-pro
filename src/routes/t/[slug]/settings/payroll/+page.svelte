<script lang="ts">
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Field from '#lib/components/ui/Field.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const s = $derived(data.settings);
	const pct = '\\d{1,3}(\\.\\d{1,2})?';
</script>

<svelte:head><title>Payroll settings · {data.tenant.name}</title></svelte:head>

<h1 class="page-title">Payroll settings</h1>

<form method="POST" class="mt-6 max-w-2xl space-y-6 panel">
	<Alert message={form?.message} />
	{#if form && 'saved' in form}<Alert tone="info" message="Payroll settings saved." />{/if}
	<div class="grid gap-4 sm:grid-cols-2">
		<label class="block text-sm font-medium text-slate-700">
			Part-month pay is based on
			<select name="payrollProrationBasis" class="mt-1 block w-full input">
				<option value="calendar" selected={s.payrollProrationBasis === 'calendar'}>Calendar days</option>
				<option value="working" selected={s.payrollProrationBasis === 'working'}>Working days</option>
			</select>
		</label>
		<Field
			label="Late days that make one unpaid day (0 = off)"
			name="latePolicyCount"
			type="number"
			min={0}
			max={31}
			required
			value={s.latePolicyCount}
		/>
		<Field
			label="Meal bills are deducted after (months)"
			name="mealPayrollLagMonths"
			type="number"
			min={0}
			max={3}
			required
			value={s.mealPayrollLagMonths}
		/>
		<Field
			label="Hours in a month for overtime pay"
			name="overtimeMonthlyHours"
			type="number"
			min={1}
			max={744}
			required
			value={s.overtimeMonthlyHours}
		/>
		<Field
			label="Overtime rate (% of hourly basic, 0 = unpaid)"
			name="overtimeRate"
			inputmode="decimal"
			pattern={pct}
			required
			value={s.overtimeRate}
		/>
		<Field
			label="Provident fund, employee (% of basic)"
			name="pfEmployeeRate"
			inputmode="decimal"
			pattern={pct}
			required
			value={s.pfEmployeeRate}
		/>
		<Field
			label="Provident fund, employer (% of basic)"
			name="pfEmployerRate"
			inputmode="decimal"
			pattern={pct}
			required
			value={s.pfEmployerRate}
		/>
		<Field
			label="Festival bonus (% of basic)"
			name="bonusRate"
			inputmode="decimal"
			pattern={pct}
			required
			value={s.bonusRate}
		/>
		<Field
			label="Months of service before a festival bonus"
			name="bonusMinServiceMonths"
			type="number"
			min={0}
			max={120}
			required
			value={s.bonusMinServiceMonths}
		/>
		<Field
			label="Months that salary arrears look back"
			name="arrearsLookbackMonths"
			type="number"
			min={1}
			max={24}
			required
			value={s.arrearsLookbackMonths}
		/>
		<Field
			label="Gratuity (days of basic per year of service)"
			name="gratuityDaysPerYear"
			type="number"
			min={0}
			max={90}
			required
			value={s.gratuityDaysPerYear}
		/>
		<Field
			label="Years of service before gratuity"
			name="gratuityMinYears"
			type="number"
			min={0}
			max={40}
			required
			value={s.gratuityMinYears}
		/>
		<Field
			label="Months before the employer provident fund vests"
			name="pfVestingMonths"
			type="number"
			min={0}
			max={120}
			required
			value={s.pfVestingMonths}
		/>
	</div>
	<label class="flex items-start gap-2 text-sm text-slate-700">
		<input type="checkbox" name="absenceUnpaid" checked={s.absenceUnpaid} class="mt-1" />
		<span>
			Cut pay for days marked absent or half day
			<span class="block text-xs text-slate-500">
				A working day with no punch and no leave counts as absent. Turn this on once everyone records attendance. When
				it is off, only unpaid leave and late days cut pay.
			</span>
		</span>
	</label>
	<label class="flex items-start gap-2 text-sm text-slate-700">
		<input type="checkbox" name="payslipEmailPdf" checked={s.payslipEmailPdf} class="mt-1" />
		<span>
			Attach the payslip PDF to the payslip email
			<span class="block text-xs text-slate-500">
				Locked with a password each employee sets on their Payslips page. People without one get the link only.
			</span>
		</span>
	</label>
	<Button type="submit">Save payroll settings</Button>
</form>
