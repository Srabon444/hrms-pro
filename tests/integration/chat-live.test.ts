import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODULE_IDS, MODULES } from '../../src/lib/modules';
import { sha256 } from '../../src/lib/server/auth/crypto';
import {
	createSession,
	deleteSession,
	deleteUserSessions,
	refreshUserSessions
} from '../../src/lib/server/auth/session';
import {
	createChannel,
	joinChannel,
	leaveChannel,
	openDirect,
	sendMessage,
	syncTenantChat
} from '../../src/lib/server/chat';
import { heartbeat, LIVE, openStream, openStreams, stopLive } from '../../src/lib/server/chat-live';
import { closePools, ownerPool } from '../../src/lib/server/db';
import { memberships } from '../../src/lib/server/db/schema';
import { recordExit } from '../../src/lib/server/exits';
import { publishLive } from '../../src/lib/server/live-bus';
import { tenantToday } from '../../src/lib/server/lifecycle';
import { saveModules } from '../../src/lib/server/modules';
import { addMember, seedTenant, setTenantStatus } from '../../src/lib/server/platform/tenants';
import { loadAccess, type requireMember } from '../../src/lib/server/rbac/access';
import { setMemberStatus, toActor } from '../../src/lib/server/rbac/members';
import { closeRedis, redisReady, rkey } from '../../src/lib/server/redis';
import { systemCtx, withTenant } from '../../src/lib/server/tenancy';
import { createTenant, createUser, TEST_LOCALE } from './helpers';

type Member = ReturnType<typeof requireMember>;
type Tenant = { id: string; slug: string };
let tenant: Tenant;
let other: Tenant;
const who: Record<string, Member> = {};
const tokens: Record<string, string> = {};
const emp: Record<string, string> = {};
const dept: Record<string, string> = {};
const sql = () => ownerPool().sql;
const sys = (t = tenant) => systemCtx(t.id);
const turnOn = (t: Tenant, extra: string[] = ['chat']) =>
	saveModules(sys(t), [...MODULE_IDS.filter((m) => MODULES[m].on), ...extra]);
const code = (p: Promise<unknown>) => p.then(() => 'ok').catch((e: { code?: string }) => e.code ?? String(e));

async function member(t: Tenant, key: string, roleKeys: string[], department: string | null) {
	const u = await createUser();
	await sql()`update users set name = ${`${key} person`} where id = ${u.id}`;
	const [e] = await sql()<{ id: string }[]>`
		insert into employees (tenant_id, code, full_name, employment_type, status, join_date, department_id)
		values (${t.id}, ${key}, ${`${key} person`}, 'full_time', 'active', '2024-01-01', ${department}) returning id`;
	emp[key] = e.id;
	const mid = await withTenant(sys(t), async (tx) => {
		const m = await addMember(tx, t.id, u.id, roleKeys);
		await tx.update(memberships).set({ employeeId: e.id }).where(eq(memberships.id, m));
		return m;
	});
	await login(key, u.id);
	who[key] = {
		user: { userId: u.id, sessionId: sha256(tokens[key]), totpEnabled: false },
		tenant: { id: t.id, slug: t.slug, name: t.slug },
		access: await loadAccess(t.id, { id: mid, status: 'active', employeeId: e.id })
	} as unknown as Member;
}

async function login(key: string, userId: string) {
	const { token } = await createSession(userId, {});
	tokens[key] = token;
	if (who[key]) who[key] = { ...who[key], user: { ...who[key].user, sessionId: sha256(token) } };
}

const open = async (key: string, lastEventId: string | null = null) => {
	const res = await openStream(who[key], who[key].user.sessionId, lastEventId);
	const reader = (res.body as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	const tap = { res, text: '', done: false, cancel: () => reader.cancel() };
	void (async () => {
		for (;;) {
			const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }));
			if (chunk.done) {
				tap.done = true;
				return;
			}
			tap.text += decoder.decode(chunk.value);
		}
	})();
	return tap;
};
type Tap = Awaited<ReturnType<typeof open>>;
const frames = (t: Tap) =>
	[...t.text.matchAll(/^id: (\d+)\ndata: (.+)$/gm)].map((m) => ({
		id: Number(m[1]),
		channel: (JSON.parse(m[2]) as { channel: string }).channel
	}));
const heard = (t: Tap) => frames(t).map((f) => f.channel);
async function until(check: () => boolean, ms = 3000) {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > ms) throw new Error('timed out waiting');
		await new Promise((r) => setTimeout(r, 20));
	}
}
const settle = () => new Promise((r) => setTimeout(r, 150));
const channelOf = async (kind: string, sourceKey: string) => {
	const [row] = await sql()<{ id: string }[]>`
		select id from chat_channels where tenant_id = ${tenant.id} and kind = ${kind} and source_key = ${sourceKey}`;
	return row.id;
};
const say = (key: string, channelId: string, body = 'hello') =>
	sendMessage(who[key], channelId, { body, mentions: [] });
const resetKeys = async () =>
	(await redisReady()).del(
		rkey('chat-sync', tenant.id),
		...Object.values(who).flatMap((m) => [
			rkey('chat-streams', m.access.membershipId),
			rkey('rl', 'chat-send', m.access.membershipId),
			rkey('rl', 'chat-create', m.access.membershipId)
		])
	);
const taps: Tap[] = [];
const watch = async (key: string, lastEventId: string | null = null) => {
	const t = await open(key, lastEventId);
	taps.push(t);
	return t;
};

beforeAll(async () => {
	tenant = await createTenant('live');
	other = await createTenant('liveb');
	await withTenant(sys(), (tx) => seedTenant(tx, tenant.id, TEST_LOCALE));
	await withTenant(sys(other), (tx) => seedTenant(tx, other.id, TEST_LOCALE));
	for (const d of ['Sales', 'Ops']) {
		const [row] = await sql()<{ id: string }[]>`
			insert into departments (tenant_id, name) values (${tenant.id}, ${d}) returning id`;
		dept[d] = row.id;
	}
	await member(tenant, 'own', ['owner'], null);
	await member(tenant, 'ann', [], dept.Sales);
	await member(tenant, 'bob', [], dept.Sales);
	await member(tenant, 'cat', [], dept.Ops);
	await member(tenant, 'dan', [], dept.Ops);
	await member(other, 'xan', ['owner'], null);
	await turnOn(tenant);
	await turnOn(other);
	await resetKeys();
	await syncTenantChat(tenant.id, true);
	await syncTenantChat(other.id, true);
});

afterAll(async () => {
	await Promise.all(taps.map((t) => t.cancel().catch(() => undefined)));
	await stopLive();
	await resetKeys();
	await closeRedis();
	await closePools();
});

describe('chat live stream', () => {
	it('streams with no-store headers and a jittered retry', async () => {
		const t = await watch('ann');
		expect(t.res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
		expect(t.res.headers.get('cache-control')).toBe('no-store');
		expect(t.res.headers.get('x-accel-buffering')).toBe('no');
		await until(() => t.text.includes(': ok'));
		const retry = Number(t.text.match(/^retry: (\d+)$/m)?.[1]);
		expect(retry).toBeGreaterThanOrEqual(2000);
		expect(retry).toBeLessThan(10_000);
		await t.cancel();
	});

	it('tells only the people seated in a channel, in the same tenant, with the message time as id', async () => {
		const sales = await channelOf('department', dept.Sales);
		const [ann, bob, cat, xan] = await Promise.all(['ann', 'bob', 'cat', 'xan'].map((k) => watch(k)));
		await say('ann', sales);
		await until(() => heard(bob).includes(sales));
		await settle();
		expect(heard(ann)).toEqual([sales]);
		expect(heard(cat)).toEqual([]);
		expect(heard(xan)).toEqual([]);
		const [row] = await sql()<{ at: string }[]>`
			select created_at as at from chat_messages where channel_id = ${sales} order by created_at desc limit 1`;
		expect(frames(bob)[0].id).toBe(new Date(row.at).getTime());
		await Promise.all([ann, bob, cat, xan].map((t) => t.cancel()));
	});

	it('reaches a direct message partner whose stream opened before the conversation existed', async () => {
		const cat = await watch('cat');
		const dan = await watch('dan');
		await until(() => cat.text.includes(': ok'));
		const dm = await openDirect(who.ann, { membershipId: who.cat.access.membershipId });
		await say('ann', dm, 'first message');
		await until(() => heard(cat).includes(dm));
		await settle();
		expect(heard(dan)).toEqual([]);
		await say('cat', dm, 'reply');
		await until(() => heard(cat).filter((c) => c === dm).length === 2);
		await Promise.all([cat.cancel(), dan.cancel()]);
	});

	it('replays what was missed since Last-Event-ID, only for own channels and at most a day back', async () => {
		const sales = await channelOf('department', dept.Sales);
		const ops = await channelOf('department', dept.Ops);
		const since = Date.now() - 1000;
		await say('cat', ops, 'ops news');
		await say('ann', sales, 'sales news');
		const bob = await watch('bob', String(since));
		await until(() => bob.text.includes(': ok'));
		expect(heard(bob)).toContain(sales);
		expect(heard(bob)).not.toContain(ops);
		const plain = await watch('bob', 'not-a-number');
		await until(() => plain.text.includes(': ok'));
		expect(heard(plain)).toEqual([]);
		await sql()`update chat_messages set created_at = now() - interval '2 days' where channel_id = ${sales}`;
		const old = await watch('bob', '0');
		await until(() => old.text.includes(': ok'));
		expect(heard(old)).not.toContain(sales);
		await Promise.all([bob.cancel(), plain.cancel(), old.cancel()]);
	});

	it('keeps at most five streams open per person and frees a seat when one closes', async () => {
		const five = await Promise.all(Array.from({ length: LIVE.perMember }, () => watch('dan')));
		expect(await code(openStream(who.dan, who.dan.user.sessionId, null))).toBe('too_many_streams');
		await five[0].cancel();
		await until(() => five[0].done);
		const again = await watch('dan');
		await until(() => again.text.includes(': ok'));
		await Promise.all([...five.slice(1), again].map((t) => t.cancel()));
	});

	it('ends a stream at once on logout and password change', async () => {
		const ann = await watch('ann');
		const bob = await watch('bob');
		await deleteSession(tokens.ann);
		await until(() => ann.done);
		await deleteUserSessions(who.bob.user.userId);
		await until(() => bob.done);
		await login('ann', who.ann.user.userId);
		await login('bob', who.bob.user.userId);
	});

	it('ends a stream at once when the membership is disabled or the organisation suspended', async () => {
		const cat = await watch('cat');
		const xan = await watch('xan');
		const dan = await watch('dan');
		await setMemberStatus(toActor(who.own), who.cat.access.membershipId, 'disabled');
		await until(() => cat.done);
		await setTenantStatus(other.id, 'suspended', who.own.user.userId);
		await until(() => xan.done);
		expect(dan.done).toBe(false);
		await setTenantStatus(other.id, 'active', who.own.user.userId);
		await setMemberStatus(toActor(who.own), who.cat.access.membershipId, 'active');
		await dan.cancel();
	});

	it('ends the stream of someone who leaves the organisation', async () => {
		const dan = await watch('dan');
		const today = await withTenant(sys(), tenantToday);
		await recordExit(who.own, emp.dan, { exitDate: today, exitType: 'resignation', exitReason: '' });
		await until(() => dan.done);
		const [m] = await sql()<
			{ status: string }[]
		>`select status from memberships where id = ${who.dan.access.membershipId}`;
		expect(m.status).toBe('ex_employee');
	});

	it('rechecks on the heartbeat: disabled user, expired session, module off, and new seats', async () => {
		const sales = await channelOf('department', dept.Sales);
		const ann = await watch('ann');
		const bob = await watch('bob');
		const cat = await watch('cat');
		await sql()`update users set status = 'disabled' where id = ${who.ann.user.userId}`;
		await sql()`update sessions set idle_expires_at = now() - interval '1 minute' where id = ${who.bob.user.sessionId}`;
		await sql()`update employees set department_id = ${dept.Sales} where id = ${emp.cat}`;
		await syncTenantChat(tenant.id, true);
		await heartbeat();
		expect(ann.done && bob.done).toBe(true);
		expect(cat.done).toBe(false);
		await until(() => cat.text.includes(': ping'));
		await sql()`update users set status = 'active' where id = ${who.ann.user.userId}`;
		await syncTenantChat(tenant.id, true);
		await say('ann', sales, 'welcome cat');
		await until(() => heard(cat).includes(sales));
		await turnOn(tenant, []);
		await heartbeat();
		expect(cat.done).toBe(true);
		await turnOn(tenant);
		expect(openStreams()).toBe(taps.filter((t) => !t.done).length);
	});

	it('gives every stream an id at once, so a reconnect can replay even before the first message', async () => {
		const ops = await channelOf('department', dept.Ops);
		const ann = await watch('ann');
		await until(() => ann.text.includes(': ok'));
		const first = Number(ann.text.match(/^id: (\d+)$/m)?.[1]);
		expect(first).toBeGreaterThan(Date.now() - 60_000);
		await ann.cancel();
		const sales = await channelOf('department', dept.Sales);
		await say('cat', sales, 'while ann was away');
		const back = await watch('ann', String(first));
		await until(() => back.text.includes(': ok'));
		expect(heard(back)).toContain(sales);
		expect(heard(back)).not.toContain(ops);
		await back.cancel();
	});

	it('replays a message whose transaction started a little before the last event id', async () => {
		const sales = await channelOf('department', dept.Sales);
		await sql()`insert into chat_messages (tenant_id, channel_id, author_membership_id, body, created_at)
			values (${tenant.id}, ${sales}, ${who.cat.access.membershipId}, 'slow commit', now() - interval '10 seconds')`;
		const ann = await watch('ann', String(Date.now()));
		await until(() => ann.text.includes(': ok'));
		expect(heard(ann)).toContain(sales);
		await ann.cancel();
	});

	it('announces a new private channel, a join and a leave to open streams at once', async () => {
		const cat = await watch('cat');
		const own = await watch('own');
		await until(() => cat.text.includes(': ok') && own.text.includes(': ok'));
		const secret = await createChannel(who.ann, {
			kind: 'private',
			name: 'Live secret',
			members: [who.cat.access.membershipId]
		});
		await say('ann', secret, 'first private message');
		await until(() => heard(cat).includes(secret));
		const town = await createChannel(who.ann, { kind: 'public', name: 'Live town', members: [] });
		await joinChannel(who.own, town);
		await say('ann', town, 'public hello');
		await until(() => heard(own).includes(town));
		await leaveChannel(who.cat, secret);
		await say('ann', secret, 'after cat left');
		await say('ann', town, 'marker');
		await until(() => heard(own).filter((c) => c === town).length === 2);
		await settle();
		expect(heard(cat).filter((c) => c === secret)).toHaveLength(1);
		await Promise.all([cat.cancel(), own.cancel()]);
	});

	it('keeps streams open when sessions are only refreshed, as after a two-factor change', async () => {
		const ann = await watch('ann');
		await until(() => ann.text.includes(': ok'));
		await refreshUserSessions(who.ann.user.userId);
		await settle();
		expect(ann.done).toBe(false);
		await ann.cancel();
	});

	it('ends a stream whose client stops reading instead of queueing without limit', async () => {
		const sales = await channelOf('department', dept.Sales);
		const before = openStreams();
		const res = await openStream(who.ann, who.ann.user.sessionId, null);
		expect(openStreams()).toBe(before + 1);
		for (let i = 0; i < LIVE.queue * 2; i++)
			await publishLive({ t: 'msg', tenant: tenant.id, channel: sales, at: Date.now() });
		await until(() => openStreams() === before);
		const text = await res.text();
		expect([...text.matchAll(/^data: /gm)].length).toBeLessThanOrEqual(LIVE.queue);
	});
});
