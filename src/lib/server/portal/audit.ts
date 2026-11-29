import { sql } from 'drizzle-orm';
import { keyedMac, keyedMacMatches } from '../auth/crypto';
import { portalConfig } from './config';
import { portalPool } from './db';
import type { PortalTx } from './staff';

const PURPOSE = 'portal-audit';

type Fields = {
	prev: string;
	id: string;
	micros: string;
	staffId: string | null;
	action: string;
	target: string;
	meta: string;
};

const payload = (f: Fields) => JSON.stringify([f.prev, f.id, f.micros, f.staffId ?? '', f.action, f.target, f.meta]);

export async function record(
	tx: PortalTx,
	staffId: string | null,
	action: string,
	target = '',
	meta: Record<string, unknown> = {}
): Promise<void> {
	await tx.execute(sql`select pg_advisory_xact_lock(hashtext('portal-audit'))`);
	const [next] = await tx.execute<{ id: string; at: string; micros: string; meta: string; prev: string }>(sql`
		select nextval(pg_get_serial_sequence('audit', 'id'))::text as id, n.at::text as at,
			(extract(epoch from n.at) * 1000000)::bigint::text as micros, ${JSON.stringify(meta)}::jsonb::text as meta,
			coalesce((select a.hash from audit a order by a.id desc limit 1), '') as prev
		from (select clock_timestamp() as at) n`);
	const hash = keyedMac(PURPOSE, payload({ ...next, staffId, action, target }), portalConfig().ring);
	await tx.execute(sql`
		insert into audit (id, at, staff_id, action, target, meta, prev, hash)
		values (${next.id}::bigint, ${next.at}::timestamptz, ${staffId}, ${action}, ${target}, ${next.meta}::jsonb, ${next.prev}, ${hash})`);
}

export async function auditBroken(): Promise<number | null> {
	let before = '';
	const rows = portalPool().sql<(Fields & { hash: string; staff_id: string | null })[]>`
		select id::text, (extract(epoch from at) * 1000000)::bigint::text as micros, staff_id, action, target,
			meta::text as meta, prev, hash
		from audit a order by a.id`;
	for await (const batch of rows.cursor(2000))
		for (const r of batch) {
			if (
				r.prev !== before ||
				!keyedMacMatches(PURPOSE, r.hash, payload({ ...r, staffId: r.staff_id }), portalConfig().ring)
			)
				return Number(r.id);
			before = r.hash;
		}
	return null;
}
