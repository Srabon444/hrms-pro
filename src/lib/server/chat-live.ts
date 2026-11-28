import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { moduleOn } from '../modules';
import { missedChannels, seatedChannels } from './chat';
import { now } from './clock';
import { authPool } from './db';
import { AppError } from './errors';
import { liveChannel, type LiveEvent } from './live-bus';
import { log } from './log';
import { moduleOverrides } from './modules';
import { userCtx, type requireMember } from './rbac/access';
import { redis, redisReady, rkey } from './redis';
import { systemCtx, withTenant } from './tenancy';

type Member = ReturnType<typeof requireMember>;

export const LIVE = {
	heartbeatMs: 20_000,
	perMember: 5,
	seatMs: 60_000,
	replayMs: 24 * 3600_000,
	replaySlackMs: 30_000,
	queue: 100
};

type Stream = {
	id: string;
	tenantId: string;
	membershipId: string;
	sessionId: string;
	channels: Set<string>;
	send: (chunk: string) => void;
	end: () => void;
};

const streams = new Set<Stream>();
let subscriber: Redis | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

const seatsKey = (membershipId: string) => rkey('chat-streams', membershipId);
const textArray = (ids: string[]) => sql`${`{${ids.join(',')}}`}::text[]`;
const uuidArray = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
const frame = (channel: string, at: number) => `id: ${at}\ndata: ${JSON.stringify({ channel })}\n\n`;

export const openStreams = () => streams.size;

export function endAllStreams() {
	for (const s of [...streams]) s.end();
}

function route(raw: string) {
	let e: LiveEvent;
	try {
		e = JSON.parse(raw) as LiveEvent;
	} catch {
		return;
	}
	if (e.t === 'msg') {
		for (const s of streams) {
			if (s.tenantId !== e.tenant) continue;
			if (e.to?.includes(s.membershipId)) s.channels.add(e.channel);
			if (s.channels.has(e.channel)) s.send(frame(e.channel, e.at));
		}
		return;
	}
	if (e.t === 'seat') {
		for (const s of streams) {
			if (s.tenantId !== e.tenant) continue;
			if (e.add?.includes(s.membershipId)) s.channels.add(e.channel);
			if (e.drop?.includes(s.membershipId)) s.channels.delete(e.channel);
		}
		return;
	}
	const ids = new Set(e.ids);
	const key = e.kind === 'session' ? 'sessionId' : e.kind === 'membership' ? 'membershipId' : 'tenantId';
	for (const s of [...streams]) if (ids.has(s[key])) s.end();
}

function listen() {
	if (subscriber) return;
	let connected = false;
	const sub = redis().duplicate({ enableOfflineQueue: true, maxRetriesPerRequest: null });
	subscriber = sub;
	sub.on('error', (err) => log.warn({ err: err.message }, 'live subscriber error'));
	sub.on('message', (_channel: string, raw: string) => route(raw));
	sub.on('ready', () => {
		if (connected) endAllStreams();
		connected = true;
	});
	sub.subscribe(liveChannel()).catch((err: Error) => log.error({ err: err.message }, 'live subscribe failed'));
	timer = setInterval(() => void heartbeat(), LIVE.heartbeatMs);
	timer.unref();
	for (const signal of ['SIGTERM', 'SIGINT'] as const)
		if (process.listenerCount(signal)) process.once(signal, endAllStreams);
}

export async function stopLive() {
	endAllStreams();
	clearInterval(timer);
	timer = undefined;
	const sub = subscriber;
	subscriber = undefined;
	await sub?.quit().catch(() => sub.disconnect());
}

async function stillAllowed(list: Stream[]) {
	const rows = await authPool().db.execute<{ sid: string; mid: string }>(sql`
		select s.id as sid, m.id as mid
		from unnest(${textArray(list.map((s) => s.sessionId))}, ${uuidArray(list.map((s) => s.membershipId))}) as w(sid, mid)
		join sessions s on s.id = w.sid
		join users u on u.id = s.user_id and u.status = 'active'
		join memberships m on m.id = w.mid and m.user_id = u.id and m.status = 'active'
		join tenants t on t.id = m.tenant_id and t.status = 'active'
		where s.expires_at > ${now().toISOString()}::timestamptz and s.idle_expires_at > ${now().toISOString()}::timestamptz
			and (s.sso_tenant_id is null or s.sso_tenant_id = m.tenant_id)`);
	return new Set(rows.map((r) => `${r.sid}|${r.mid}`));
}

async function refreshTenant(tenantId: string, list: Stream[]) {
	const seats = await withTenant(systemCtx(tenantId), async (tx) => {
		if (!moduleOn(await moduleOverrides(tx), 'chat')) return null;
		return seatedChannels(tx, [...new Set(list.map((s) => s.membershipId))]);
	});
	for (const s of list) {
		if (!seats) s.end();
		else s.channels = new Set(seats.get(s.membershipId) ?? []);
	}
}

let beating = false;

export async function heartbeat() {
	const list = [...streams];
	if (!list.length || beating) return;
	beating = true;
	try {
		const ok = await stillAllowed(list);
		const live = list.filter((s) => ok.has(`${s.sessionId}|${s.membershipId}`) || (s.end(), false));
		const byTenant = Map.groupBy(live, (s) => s.tenantId);
		await [...byTenant].reduce<Promise<void>>(
			(prior, [tenantId, group]) =>
				prior.then(() =>
					refreshTenant(tenantId, group).catch((err: Error) =>
						log.warn({ tenantId, err: err.message }, 'live refresh failed')
					)
				),
			Promise.resolve()
		);
		const seats = redis().pipeline();
		const until = Date.now() + LIVE.seatMs;
		for (const s of live.filter((x) => streams.has(x))) {
			seats.zadd(seatsKey(s.membershipId), until, s.id).pexpire(seatsKey(s.membershipId), LIVE.seatMs);
			s.send(': ping\n\n');
		}
		await seats.exec();
	} catch (err) {
		log.warn({ err: (err as Error).message }, 'live heartbeat failed');
	} finally {
		beating = false;
	}
}

async function takeSeat(membershipId: string, id: string) {
	const r = await redisReady().catch(() => {
		throw new AppError('unavailable', 'Live updates are unavailable right now.', 503);
	});
	const key = seatsKey(membershipId);
	const t = Date.now();
	const res = await r
		.multi()
		.zremrangebyscore(key, '-inf', t)
		.zadd(key, t + LIVE.seatMs, id)
		.zcard(key)
		.pexpire(key, LIVE.seatMs)
		.exec();
	if (Number(res?.[2]?.[1] ?? 0) <= LIVE.perMember) return;
	await r.zrem(key, id);
	throw new AppError('too_many_streams', 'Too many open chat windows. Close one and reload.', 429);
}

const lastEventSchema = (raw: string | null) => {
	const at = raw && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
	if (at === null) return null;
	return new Date(Math.max(at - LIVE.replaySlackMs, now().getTime() - LIVE.replayMs));
};

export async function openStream(m: Member, sessionId: string, lastEventId: string | null) {
	const membershipId = m.access.membershipId;
	const id = randomUUID();
	await takeSeat(membershipId, id);
	const encoder = new TextEncoder();
	let stream: Stream | undefined;
	const body = new ReadableStream<Uint8Array>(
		{
			start(controller) {
				let open = true;
				stream = {
					id,
					tenantId: m.tenant.id,
					membershipId,
					sessionId,
					channels: new Set(),
					send(chunk) {
						if (!open) return;
						if ((controller.desiredSize ?? 0) <= 0) return this.end();
						try {
							controller.enqueue(encoder.encode(chunk));
						} catch {
							this.end();
						}
					},
					end() {
						if (!open) return;
						open = false;
						streams.delete(this);
						redis()
							.zrem(seatsKey(membershipId), id)
							.catch(() => undefined);
						try {
							controller.close();
						} catch {
							void 0;
						}
					}
				};
			},
			cancel() {
				stream?.end();
			}
		},
		new CountQueuingStrategy({ highWaterMark: LIVE.queue })
	);
	const s = stream as Stream;
	try {
		listen();
		const since = lastEventSchema(lastEventId);
		const opened = now().getTime();
		const missed = await withTenant(userCtx(m), async (tx) => {
			const seats = await seatedChannels(tx, [membershipId]);
			s.channels = new Set(seats.get(membershipId) ?? []);
			streams.add(s);
			return since ? missedChannels(tx, membershipId, since) : [];
		});
		s.send(`retry: ${2000 + Math.floor(Math.random() * 8000)}\n\n`);
		for (const row of missed) s.send(frame(row.channel, Number(row.at)));
		s.send(`id: ${opened}\n: ok\n\n`);
	} catch (err) {
		s.end();
		throw err;
	}
	return new Response(body, {
		headers: {
			'content-type': 'text/event-stream; charset=utf-8',
			'cache-control': 'no-store',
			'x-accel-buffering': 'no'
		}
	});
}
