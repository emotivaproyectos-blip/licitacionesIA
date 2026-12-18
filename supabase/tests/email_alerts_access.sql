\set ON_ERROR_STOP on
-- Ejecutar después de organization_access.sql, en una base de pruebas desechable.
create role service_role nologin bypassrls;
alter table auth.users add column deleted_at timestamptz, add column banned_until timestamptz;
\ir ../app/db/email_alerts.sql

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('20000000-0000-0000-0000-000000000001', 'alerts-a@example.invalid', now(), '{"nit":"999000100"}'),
  ('20000000-0000-0000-0000-000000000002', 'alerts-b@example.invalid', now(), '{"nit":"999000200"}');

select organization_id as owner_org from public.users where email = 'alerts-a@example.invalid' \gset
select set_config('request.jwt.claim.sub', '20000000-0000-0000-0000-000000000001', false);
set role authenticated;

insert into public.licitia_alert_preferences values
  (:'owner_org', '20000000-0000-0000-0000-000000000001', true, '{Bogotá D.C.}', '{7210}');

do $$
begin
  begin
    update public.licitia_alert_preferences set recipient_user_id = '20000000-0000-0000-0000-000000000002';
    raise exception 'El administrador pudo elegir un destinatario ajeno';
  exception when insufficient_privilege then null;
  end;
  if has_table_privilege('public.licitia_alert_recipients', 'SELECT')
    or has_column_privilege('public.licitia_alert_deliveries', 'payload', 'SELECT') then
    raise exception 'El navegador puede leer los datos reservados del programador';
  end if;
end;
$$;

select set_config('request.jwt.claim.sub', '20000000-0000-0000-0000-000000000002', false);
do $$
begin
  if exists (select 1 from public.licitia_alert_preferences) then
    raise exception 'La segunda empresa puede ver las preferencias de la primera';
  end if;
end;
$$;

reset role;
set role service_role;
insert into public.licitia_alert_deliveries (organization_id, digest_date, status, match_count)
values (:'owner_org', '2026-12-10', 'no_matches', 0);
insert into public.licitia_alert_deliveries (organization_id, digest_date, status, match_count)
values (:'owner_org', '2026-12-10', 'pending', 5) on conflict do nothing;

do $$
begin
  if (select count(*) from public.licitia_alert_deliveries) <> 1
    or not exists (select 1 from public.licitia_alert_recipients where email = 'alerts-a@example.invalid') then
    raise exception 'La consulta interna o la reserva de envío no es válida';
  end if;
end;
$$;

reset role;
set role authenticated;
do $$
begin
  if exists (select digest_date from public.licitia_alert_deliveries) then
    raise exception 'La segunda empresa puede ver el historial de la primera';
  end if;
end;
$$;
select set_config('request.jwt.claim.sub', '20000000-0000-0000-0000-000000000001', false);
do $$
begin
  if not exists (select digest_date from public.licitia_alert_deliveries where status = 'no_matches') then
    raise exception 'La primera empresa no puede consultar su historial';
  end if;
end;
$$;

reset role;
update public.users set role = 'member' where email = 'alerts-a@example.invalid';
set role service_role;
do $$
begin
  if exists (select 1 from public.licitia_alert_recipients) then
    raise exception 'El programador conserva un destinatario sin rol de administración';
  end if;
end;
$$;
reset role;
