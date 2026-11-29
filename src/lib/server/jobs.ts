import type { Processor } from 'bullmq';
import { purgeAiUsage } from './ai/service';
import { runAttrition } from './analytics';
import { runAttendance } from './attendance';
import { runChat } from './chat';
import { runLifecycle } from './exits';
import { runLearning } from './learning';
import { runLeaveAccrual } from './leave';
import { runCelebrations } from './directory';
import { runEventReminders } from './events';
import { runFormReminders } from './forms';
import { runReferralRewards } from './job-board';
import { extractFileText, reconcileFileTexts, type FileTextJob } from './file-text';
import { checkSeatOverage, jobTenants, raiseClock, tenantRestricted, type JobTenant } from './licence';
import { heartbeatLeases } from './licence-online';
import { log } from './log';
import { deliverMail, SYSTEM_MAIL, type Mail } from './mail';
import { sendMealBill, sweepMealBills, type BillJob } from './meal-bills';
import { runMeals } from './meal-orders';
import { purgeCandidates } from './recruitment';
import { withPayslip } from './payslip-mail';
import { expireSwaps } from './shift-swaps';
import { runSteps } from './steps';
import type { QueueName } from './queue';
import { deliverWebhook, runWebhooks, type WebhookJob } from './webhooks';

export const LIFECYCLE_STEPS = {
	exits: runLifecycle,
	leaveAccrual: runLeaveAccrual,
	attendance: runAttendance,
	meals: runMeals,
	mealBills: sweepMealBills,
	candidates: purgeCandidates,
	celebrations: runCelebrations,
	eventReminders: runEventReminders,
	swaps: expireSwaps,
	aiRetention: purgeAiUsage,
	fileTexts: reconcileFileTexts,
	webhooks: runWebhooks,
	referralRewards: runReferralRewards,
	learning: runLearning,
	formReminders: runFormReminders,
	attrition: runAttrition,
	chat: runChat,
	licenceClock: raiseClock,
	licenceSeats: checkSeatOverage,
	licenceHeartbeat: heartbeatLeases
} satisfies Record<string, (tenants: JobTenant[]) => Promise<unknown>>;

type JobClass = 'always' | 'unrestricted';
type Step = keyof typeof LIFECYCLE_STEPS;

export const STEP_CLASS: Record<Step, JobClass> = {
	exits: 'always',
	leaveAccrual: 'always',
	attendance: 'always',
	meals: 'always',
	mealBills: 'unrestricted',
	candidates: 'always',
	celebrations: 'unrestricted',
	eventReminders: 'unrestricted',
	swaps: 'always',
	aiRetention: 'always',
	fileTexts: 'always',
	webhooks: 'unrestricted',
	referralRewards: 'always',
	learning: 'unrestricted',
	formReminders: 'unrestricted',
	attrition: 'unrestricted',
	chat: 'always',
	licenceClock: 'always',
	licenceSeats: 'always',
	licenceHeartbeat: 'always'
};

export const tenantsFor = (step: Step, all: JobTenant[]): JobTenant[] =>
	STEP_CLASS[step] === 'always' ? all : all.filter((t) => !t.restricted);

export async function lifecycle(): Promise<void> {
	const all = await jobTenants();
	const restricted = all.filter((t) => t.restricted).map((t) => t.id);
	if (restricted.length) log.warn({ tenantIds: restricted }, 'lifecycle skips licensed steps for restricted tenants');
	await runSteps(
		Object.fromEntries(
			(Object.keys(LIFECYCLE_STEPS) as Step[]).map((step) => [step, () => LIFECYCLE_STEPS[step](tenantsFor(step, all))])
		)
	);
}

export const QUEUE_CLASS: Record<QueueName, JobClass | 'mail'> = {
	mail: 'mail',
	lifecycle: 'always',
	'file-text': 'always',
	'meal-bills': 'unrestricted',
	webhooks: 'unrestricted'
};

const alwaysSent = (m: Mail) => !m.tenantId || m.tenantId === SYSTEM_MAIL || !!m.security;

const gate =
	(name: QueueName, run: Processor): Processor =>
	async (job) => {
		const cls = QUEUE_CLASS[name];
		if (cls === 'always' || (cls === 'mail' && alwaysSent(job.data as Mail))) return run(job);
		const { tenantId } = job.data as { tenantId: string };
		if (!(await tenantRestricted(tenantId))) return run(job);
		log.warn({ queue: name, jobId: job.id, tenantId }, 'job dropped for a restricted licence');
	};

export const processors: Record<QueueName, Processor> = {
	mail: gate('mail', async (job) => deliverMail(await withPayslip(job.data as Mail))),
	'meal-bills': gate('meal-bills', (job) => sendMealBill(job.data as BillJob)),
	lifecycle: gate('lifecycle', lifecycle),
	'file-text': gate('file-text', (job) => extractFileText(job.data as FileTextJob)),
	webhooks: gate('webhooks', (job) => deliverWebhook(job.data as WebhookJob))
};
