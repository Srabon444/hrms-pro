create or replace function audit_append_only() returns trigger language plpgsql
set search_path = pg_catalog, public
as $$
begin
	raise exception 'audit is append only';
end $$;

drop trigger if exists audit_append_only on audit;
create trigger audit_append_only before update or delete on audit for each row execute function audit_append_only();
drop trigger if exists audit_append_only_truncate on audit;
create trigger audit_append_only_truncate before truncate on audit for each statement execute function audit_append_only();

create or replace function licence_versions_settled() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') or old.status <> 'pending' then raise exception 'decided licence versions cannot change'; end if;
  return new;
end $$;
drop trigger if exists licence_versions_settled on licence_versions;
create trigger licence_versions_settled before update or delete on licence_versions for each row execute function licence_versions_settled();

create or replace function licences_kept() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') or old.revoked_at is not null or new.id <> old.id or new.instance_id <> old.instance_id
    or new.scope <> old.scope or new.tenant_id is distinct from old.tenant_id or new.customer_id <> old.customer_id then
    raise exception 'licences keep their binding and stay revoked';
  end if;
  return new;
end $$;
drop trigger if exists licences_kept on licences;
create trigger licences_kept before update or delete on licences for each row execute function licences_kept();

drop trigger if exists licence_versions_settled_truncate on licence_versions;
create trigger licence_versions_settled_truncate before truncate on licence_versions for each statement execute function licence_versions_settled();
drop trigger if exists licences_kept_truncate on licences;
create trigger licences_kept_truncate before truncate on licences for each statement execute function licences_kept();
