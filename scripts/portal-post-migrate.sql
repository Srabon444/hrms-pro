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
