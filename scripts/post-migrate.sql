create or replace function touch_updated_at() returns trigger
language plpgsql as $$
begin
	if (to_jsonb(NEW) - 'updated_at') = (to_jsonb(OLD) - 'updated_at') then
		NEW.updated_at := OLD.updated_at;
	else
		NEW.updated_at := clock_timestamp();
	end if;
	return NEW;
end $$;

create or replace function audit_row() returns trigger
language plpgsql security invoker as $$
declare
	reg record;
	old_j jsonb;
	new_j jsonb;
	changed text[];
	masked text[];
	shown_old jsonb;
	shown_new jsonb;
	sens_old jsonb;
	sens_new jsonb;
	audit_id uuid;
	k text;
begin
	select * into reg from public.audit_registry where table_name = TG_TABLE_NAME;
	if not found or reg.mode = 'excluded' then
		return null;
	end if;
	if TG_OP <> 'INSERT' then old_j := to_jsonb(OLD) - 'updated_at' - 'created_at'; end if;
	if TG_OP <> 'DELETE' then new_j := to_jsonb(NEW) - 'updated_at' - 'created_at'; end if;

	if TG_OP = 'UPDATE' then
		select coalesce(array_agg(n.key order by n.key), '{}') into changed
		from jsonb_each(new_j) n
		where n.value is distinct from old_j -> n.key;
		if cardinality(changed) = 0 then
			return null;
		end if;
	else
		select coalesce(array_agg(x order by x), '{}') into changed from jsonb_object_keys(coalesce(new_j, old_j)) x;
	end if;

	if reg.mode = 'row_only' then
		insert into public.audit_log (tenant_id, actor_user_id, actor_kind, table_name, row_id, op, changed_columns)
		values (
			(coalesce(new_j, old_j) ->> 'tenant_id')::uuid,
			nullif(current_setting('app.user_id', true), '')::uuid,
			coalesce(nullif(current_setting('app.actor', true), ''), 'user'),
			TG_TABLE_NAME,
			(coalesce(new_j, old_j) ->> 'id')::uuid,
			TG_OP,
			changed
		);
		return null;
	end if;

	shown_old := '{}'::jsonb;
	shown_new := '{}'::jsonb;
	sens_old := '{}'::jsonb;
	sens_new := '{}'::jsonb;
	masked := '{}';
	foreach k in array changed loop
		if k = any(reg.plain_columns) then
			if old_j is not null then shown_old := shown_old || jsonb_build_object(k, old_j -> k); end if;
			if new_j is not null then shown_new := shown_new || jsonb_build_object(k, new_j -> k); end if;
		else
			masked := masked || k;
			if old_j is not null then
				shown_old := shown_old || jsonb_build_object(k, '***');
				sens_old := sens_old || jsonb_build_object(k, old_j -> k);
			end if;
			if new_j is not null then
				shown_new := shown_new || jsonb_build_object(k, '***');
				sens_new := sens_new || jsonb_build_object(k, new_j -> k);
			end if;
		end if;
	end loop;

	insert into public.audit_log (tenant_id, actor_user_id, actor_kind, table_name, row_id, op, changed_columns, old_values, new_values)
	values (
		(coalesce(new_j, old_j) ->> 'tenant_id')::uuid,
		nullif(current_setting('app.user_id', true), '')::uuid,
		coalesce(nullif(current_setting('app.actor', true), ''), 'user'),
		TG_TABLE_NAME,
		(coalesce(new_j, old_j) ->> 'id')::uuid,
		TG_OP,
		changed,
		case when old_j is null then null else shown_old end,
		case when new_j is null then null else shown_new end
	)
	returning id into audit_id;

	if cardinality(masked) > 0 then
		insert into public.audit_sensitive (tenant_id, audit_id, old_values, new_values)
		values (
			(coalesce(new_j, old_j) ->> 'tenant_id')::uuid,
			audit_id,
			case when old_j is null then null else sens_old end,
			case when new_j is null then null else sens_new end
		);
	end if;
	return null;
end $$;

create or replace function audit_inserted_rows() returns trigger
language plpgsql security invoker as $$
declare
	reg record;
begin
	select * into reg from public.audit_registry where table_name = TG_TABLE_NAME;
	if not found or reg.mode = 'excluded' then
		return null;
	end if;
	with src as (
		select gen_random_uuid() as audit_id, to_jsonb(n) - 'updated_at' - 'created_at' as j from new_rows n
	), keyed as (
		select s.audit_id, s.j, c.changed, c.masked
		from src s
		cross join lateral (
			select array_agg(k order by k) as changed, coalesce(array_agg(k order by k) filter (where not k = any(reg.plain_columns)), '{}') as masked
			from jsonb_object_keys(s.j) k
		) c
	), logged as (
		insert into public.audit_log (id, tenant_id, actor_user_id, actor_kind, table_name, row_id, op, changed_columns, new_values)
		select
			audit_id,
			(j ->> 'tenant_id')::uuid,
			nullif(current_setting('app.user_id', true), '')::uuid,
			coalesce(nullif(current_setting('app.actor', true), ''), 'user'),
			TG_TABLE_NAME,
			(j ->> 'id')::uuid,
			'INSERT',
			changed,
			case when reg.mode = 'row_only' then null
				else (select jsonb_object_agg(k, case when k = any(reg.plain_columns) then j -> k else to_jsonb('***'::text) end) from unnest(changed) k)
			end
		from keyed
	)
	insert into public.audit_sensitive (tenant_id, audit_id, new_values)
	select (j ->> 'tenant_id')::uuid, audit_id, (select jsonb_object_agg(k, j -> k) from unnest(masked) k)
	from keyed
	where reg.mode <> 'row_only' and cardinality(masked) > 0;
	return null;
end $$;

do $$
declare
	t record;
	tenant_expr constant text := $e$tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid$e$;
	access_expr text;
	p record;
	reg_mode text;
begin
	for t in
		select c.table_name
		from information_schema.columns c
		join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name
		where c.table_schema = 'public' and c.column_name = 'tenant_id' and tb.table_type = 'BASE TABLE'
	loop
		execute format('alter table public.%I enable row level security', t.table_name);
		execute format('alter table public.%I force row level security', t.table_name);

		for p in select policyname from pg_policies where schemaname = 'public' and tablename = t.table_name and policyname like 'hrms\_%' loop
			execute format('drop policy %I on public.%I', p.policyname, t.table_name);
		end loop;

		execute format('create policy hrms_tenant on public.%I as restrictive for all to hrms_app using (%s) with check (%s)',
			t.table_name, tenant_expr, tenant_expr);

		select case when t.table_name not in ('comp_proposals', 'attrition_scores') and exists (select 1 from information_schema.columns e where e.table_schema = 'public' and e.table_name = t.table_name and e.column_name = 'employee_id')
			then format('employee_id = nullif(current_setting(''app.employee_id'', true), '''')::uuid or current_setting(''app.%s'', true) = ''on''', o.flag)
			else format('current_setting(''app.%s'', true) = ''on''', o.flag) end
		into access_expr from owner_row_tables o where o.table_name = t.table_name;
		if t.table_name = 'member_secrets' then
			access_expr := 'exists (select 1 from public.memberships m where m.id = membership_id and m.user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid) or current_setting(''app.payroll_all'', true) = ''on'' or current_setting(''app.kiosk_pins'', true) = ''on''';
		end if;

		if t.table_name = 'audit_sensitive' then
			execute format('create policy hrms_read on public.%I for select to hrms_app using (current_setting(''app.audit_sensitive'', true) = ''on'')', t.table_name);
			execute format('create policy hrms_write on public.%I for insert to hrms_app with check (true)', t.table_name);
		elsif access_expr is not null then
			execute format('create policy hrms_access on public.%I for all to hrms_app using (%s) with check (%s)', t.table_name, access_expr, access_expr);
		else
			execute format('create policy hrms_access on public.%I for all to hrms_app using (true) with check (true)', t.table_name);
		end if;

		execute format('revoke all on public.%I from public, hrms_app, hrms_auth', t.table_name);
		if t.table_name in ('audit_log', 'audit_sensitive') then
			execute format('grant select, insert on public.%I to hrms_app', t.table_name);
		else
			execute format('grant select, insert, update, delete on public.%I to hrms_app', t.table_name);
		end if;

		if t.table_name in ('memberships', 'invitations', 'tenant_settings', 'sso_connections', 'user_identities') then
			execute format('create policy hrms_auth_read on public.%I for select to hrms_auth using (true)', t.table_name);
			if t.table_name = 'sso_connections' then
				execute 'grant select (id, tenant_id, provider, active, enforce) on public.sso_connections to hrms_auth';
			else
				execute format('grant select on public.%I to hrms_auth', t.table_name);
			end if;
		end if;

		execute format('drop trigger if exists hrms_audit on public.%I', t.table_name);
		execute format('drop trigger if exists hrms_audit_insert on public.%I', t.table_name);
		select mode into reg_mode from audit_registry where table_name = t.table_name;
		if reg_mode is not null and reg_mode <> 'excluded' then
			execute format('create trigger hrms_audit after update or delete on public.%I for each row execute function audit_row()', t.table_name);
			execute format('create trigger hrms_audit_insert after insert on public.%I referencing new table as new_rows for each statement execute function audit_inserted_rows()', t.table_name);
		end if;
	end loop;

	for t in
		select c.table_name
		from information_schema.columns c
		join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name
		where c.table_schema = 'public' and c.column_name = 'updated_at' and tb.table_type = 'BASE TABLE'
	loop
		execute format('drop trigger if exists hrms_touch on public.%I', t.table_name);
		execute format('create trigger hrms_touch before update on public.%I for each row execute function touch_updated_at()', t.table_name);
	end loop;
end $$;

revoke all on public.tenants, public.users, public.sessions, public.password_resets, public.platform_audit from public, hrms_app, hrms_auth;
grant select, insert, update on public.tenants to hrms_auth;
grant select, insert, update, delete on public.users, public.sessions, public.password_resets to hrms_auth;
grant select, insert on public.platform_audit to hrms_auth;
revoke all on public.instance from public, hrms_app, hrms_auth;
grant select on public.instance to hrms_auth;
revoke all on public.licences from public, hrms_app, hrms_auth;
grant select, insert, update on public.licences to hrms_auth;
revoke all on public.licence_leases from public, hrms_app, hrms_auth;
grant select, insert, update on public.licence_leases to hrms_auth;
revoke all on public.licence_revoked_kids from public, hrms_app, hrms_auth;
grant select, insert on public.licence_revoked_kids to hrms_auth;
revoke all on public.audit_registry, public.owner_row_tables from public, hrms_app, hrms_auth;
grant select on public.audit_registry to hrms_app;

create or replace view public.tenant_users with (security_barrier) as
select
	m.tenant_id,
	m.id as membership_id,
	m.status as membership_status,
	m.employee_id,
	m.last_used_at,
	u.id as user_id,
	u.email,
	coalesce(e.full_name, u.name) as name,
	u.last_login_at,
	u.totp_enabled,
	u.status as user_status
from public.memberships m
join public.users u on u.id = m.user_id
left join public.employees e on e.id = m.employee_id and e.tenant_id = m.tenant_id
where m.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid;

revoke all on public.tenant_users from public, hrms_auth;
grant select on public.tenant_users to hrms_app;

create or replace function public.purge_audit() returns integer
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
	tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
	keep_days integer;
	removed integer;
begin
	if tid is null or current_setting('app.actor', true) is distinct from 'system' then
		raise exception 'purge_audit requires a system tenant context';
	end if;
	select retention_audit_days into keep_days from public.tenant_settings where tenant_id = tid;
	if keep_days is null or keep_days < 365 then
		raise exception 'retention_audit_days missing or below the 365 day floor';
	end if;
	delete from public.audit_log where tenant_id = tid and created_at < now() - make_interval(days => keep_days);
	get diagnostics removed = row_count;
	return removed;
end $$;

revoke all on function public.purge_audit() from public;
grant execute on function public.purge_audit() to hrms_app;

create or replace function public.auth_accept_invitation(p_token_hash text, p_user_id uuid) returns uuid
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
	inv public.invitations%rowtype;
	usr public.users%rowtype;
	mid uuid;
begin
	select * into inv from public.invitations
	where token_hash = p_token_hash and accepted_at is null and revoked_at is null and expires_at > now()
	for update;
	if not found then
		raise exception 'invitation_invalid' using errcode = 'P0001';
	end if;
	if inv.invited_by_membership_id is not null and not exists (
		select 1 from public.memberships
		where id = inv.invited_by_membership_id and tenant_id = inv.tenant_id and status = 'active'
	) then
		raise exception 'invitation_invalid' using errcode = 'P0001';
	end if;
	if not exists (select 1 from public.tenants where id = inv.tenant_id and status = 'active') then
		raise exception 'invitation_invalid' using errcode = 'P0001';
	end if;
	select * into usr from public.users where id = p_user_id and status = 'active';
	if not found or usr.email <> inv.email then
		raise exception 'invitation_email_mismatch' using errcode = 'P0001';
	end if;

	insert into public.memberships (tenant_id, user_id, employee_id, status)
	values (inv.tenant_id, p_user_id, inv.employee_id, 'active')
	on conflict (tenant_id, user_id) do update
		set status = 'active', employee_id = coalesce(excluded.employee_id, public.memberships.employee_id), ex_access_until = null, disabled_by = null
		where public.memberships.status <> 'ex_employee'
	returning id into mid;
	if mid is null then
		raise exception 'invitation_invalid' using errcode = 'P0001';
	end if;

	insert into public.membership_roles (tenant_id, membership_id, role_id)
	select inv.tenant_id, mid, r.id
	from public.roles r
	where r.tenant_id = inv.tenant_id and (r.id = any(inv.role_ids) or r.key = 'employee')
	on conflict do nothing;

	update public.invitations set accepted_at = now() where id = inv.id;
	return mid;
end $$;

revoke all on function public.auth_accept_invitation(text, uuid) from public;
grant execute on function public.auth_accept_invitation(text, uuid) to hrms_auth;

create or replace function public.public_token_lookup(p_kind text, p_hash text) returns table (tenant_id uuid, id uuid)
language plpgsql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
	if p_kind = 'calendar_feed' then
		return query select f.tenant_id, f.id from public.calendar_feeds f where f.token_hash = p_hash and f.revoked_at is null;
	elsif p_kind = 'kiosk_device' then
		return query select k.tenant_id, k.id from public.kiosk_devices k where k.token_hash = p_hash and k.revoked_at is null;
	elsif p_kind = 'api_key' then
		return query select a.tenant_id, a.id from public.api_keys a
			where a.key_hash = p_hash and a.revoked_at is null and a.expires_at > now();
	elsif p_kind = 'attendance_device' then
		return query select d.tenant_id, d.id from public.attendance_devices d where d.key_hash = p_hash and d.revoked_at is null;
	elsif p_kind = 'scim' then
		return query select c.tenant_id, c.id from public.sso_connections c where c.scim_token_hash = p_hash;
	elsif p_kind = 'sso_domain' then
		return query select d.tenant_id, d.connection_id from public.sso_domains d
			join public.sso_connections c on c.tenant_id = d.tenant_id and c.id = d.connection_id
			where d.domain = p_hash and d.verified_at is not null and c.active;
	elsif p_kind = 'kiosk_pair' then
		return query select k.tenant_id, k.id from public.kiosk_devices k
			where k.pair_hash = p_hash and k.pair_expires_at > now() and k.revoked_at is null;
	elsif p_kind = 'signature_signer' then
		return query select s.tenant_id, s.id from public.signature_signers s where s.token_hash = p_hash;
	else
		raise exception 'unknown_token_kind' using errcode = 'P0001';
	end if;
end $$;

revoke all on function public.public_token_lookup(text, text) from public;
grant execute on function public.public_token_lookup(text, text) to hrms_auth;

create or replace function public.licence_usage(p_tenant uuid) returns table (tenants int, seats int)
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
	select (select count(*)::int from public.tenants t where t.status = 'active' and (p_tenant is null or t.id = p_tenant)),
		(select count(*)::int from public.employees e where e.status <> 'exited' and (p_tenant is null or e.tenant_id = p_tenant))
		+ (select count(*)::int from public.memberships m
			where m.status = 'active' and m.employee_id is null and (p_tenant is null or m.tenant_id = p_tenant))
$$;
revoke all on function public.licence_usage(uuid) from public;
grant execute on function public.licence_usage(uuid) to hrms_auth, hrms_app;

create or replace function public.licence_seats_by_tenant() returns table (tenant_id uuid, seats int)
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
	select t.id,
		(select count(*)::int from public.employees e where e.tenant_id = t.id and e.status <> 'exited')
		+ (select count(*)::int from public.memberships m
			where m.tenant_id = t.id and m.status = 'active' and m.employee_id is null)
	from public.tenants t where t.status = 'active'
$$;
revoke all on function public.licence_seats_by_tenant() from public;
grant execute on function public.licence_seats_by_tenant() to hrms_auth;

create or replace function public.raise_time_high_water() returns timestamptz
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
	mark timestamptz;
	since timestamptz;
	t timestamptz;
begin
	select i.time_high_water, i.raised_at into mark, since from public.instance i;
	t := clock_timestamp();
	if since is not null and t >= since and t < since + interval '50 minutes' then
		return mark;
	end if;
	select i.time_high_water, i.raised_at into mark, since from public.instance i for update;
	t := clock_timestamp();
	if since is null or t >= since + interval '50 minutes' or t < since then
		mark := greatest(mark, least(t, coalesce(mark, t) + interval '2 hours'));
		update public.instance set time_high_water = mark, raised_at = t;
	end if;
	return mark;
end $$;
revoke all on function public.raise_time_high_water() from public;
grant execute on function public.raise_time_high_water() to hrms_auth;

create or replace function public.reset_time_high_water(p_at timestamptz) returns void
language sql security definer
set search_path = pg_catalog, public, pg_temp
as $$
	update public.instance set time_high_water = p_at, raised_at = now()
$$;
revoke all on function public.reset_time_high_water(timestamptz) from public;
grant execute on function public.reset_time_high_water(timestamptz) to hrms_auth;

create or replace function public.revoke_user_calendar_feeds(p_user_id uuid) returns integer
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
	n integer;
begin
	update public.calendar_feeds f set revoked_at = now()
	where f.revoked_at is null and f.membership_id in (select m.id from public.memberships m where m.user_id = p_user_id);
	get diagnostics n = row_count;
	return n;
end $$;

revoke all on function public.revoke_user_calendar_feeds(uuid) from public;
grant execute on function public.revoke_user_calendar_feeds(uuid) to hrms_auth;

create or replace function public.revoke_user_api_keys(p_user_id uuid) returns integer
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
	n integer;
begin
	update public.api_keys a set revoked_at = now()
	where a.revoked_at is null and a.created_by_membership_id in (select m.id from public.memberships m where m.user_id = p_user_id);
	get diagnostics n = row_count;
	return n;
end $$;

revoke all on function public.revoke_user_api_keys(uuid) from public;
grant execute on function public.revoke_user_api_keys(uuid) to hrms_auth;

update letter_templates set body = replace(body, 'BDT {{salary.', '{{salary.currency}} {{salary.') where body like '%BDT {{salary.%';

update attendance_days d set time_zone = s.timezone from tenant_settings s where s.tenant_id = d.tenant_id and d.time_zone is null;
