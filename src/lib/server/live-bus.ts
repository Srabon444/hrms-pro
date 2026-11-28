import { log } from './log';
import { redisReady, rkey } from './redis';
import { afterCommit, insideTenantTx } from './tenancy';

export type LiveEvent =
	| { t: 'msg'; tenant: string; channel: string; at: number; to?: string[] }
	| { t: 'seat'; tenant: string; channel: string; add?: string[]; drop?: string[] }
	| { t: 'close'; kind: 'session' | 'membership' | 'tenant'; ids: string[] };

export const liveChannel = () => rkey('live');

async function send(e: LiveEvent) {
	await redisReady()
		.then((r) => r.publish(liveChannel(), JSON.stringify(e)))
		.catch((err: Error) => log.warn({ err: err.message, t: e.t }, 'live publish failed'));
}

export function publishLive(e: LiveEvent): Promise<void> {
	if (e.t === 'close' && !e.ids.length) return Promise.resolve();
	if (!insideTenantTx()) return send(e);
	afterCommit(() => send(e));
	return Promise.resolve();
}

export const closeStreams = (kind: 'session' | 'membership' | 'tenant', ids: string[]) =>
	publishLive({ t: 'close', kind, ids });
