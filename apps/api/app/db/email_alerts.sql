-- Preferencias por empresa e historial del resumen diario de mínima cuantía.
begin;

create table if not exists public.licitia_alert_preferences (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  recipient_user_id uuid not null references auth.users(id) on delete cascade,
  enabled boolean not null default false,
  departments text[] not null check (cardinality(departments) between 1 and 33
    and length(array_to_string(departments, ',')) <= 1500),
  unspsc_codes text[] not null check (cardinality(unspsc_codes) between 1 and 100
    and array_to_string(unspsc_codes, ',') ~ '^([0-9]{2}([0-9]{2}){0,3})(,[0-9]{2}([0-9]{2}){0,3})*$'
    and array_position(unspsc_codes, null) is null)
);

create table if not exists public.licitia_alert_deliveries (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  digest_date date not null,
  status text not null check (status in ('pending', 'sent', 'no_matches', 'failed')),
  match_count integer not null check (match_count >= 0),
  payload jsonb,
  valid_until timestamptz,
  provider_id text,
  sent_at timestamptz,
  primary key (organization_id, digest_date)
);

alter table public.licitia_alert_preferences enable row level security;
alter table public.licitia_alert_deliveries enable row level security;
revoke all on public.licitia_alert_preferences, public.licitia_alert_deliveries from public, anon, authenticated;
grant select, insert, update on public.licitia_alert_preferences to authenticated;
grant select (organization_id, digest_date, status, match_count, sent_at) on public.licitia_alert_deliveries to authenticated;
grant select, insert, update on public.licitia_alert_deliveries to service_role;

create or replace function licitia_private.current_alert_manager_org()
returns uuid language sql stable security definer set search_path = '' as $$
  select p.organization_id from public.users p
  where p.auth_user_id = (select auth.uid())
    and p.role in ('owner', 'admin')
    and p.deleted_at is null and p.membership_verified_at is not null
    and p.organization_id = (select licitia_private.current_organization_id())
$$;
revoke all on function licitia_private.current_alert_manager_org() from public, anon, authenticated;
grant execute on function licitia_private.current_alert_manager_org() to authenticated;

drop policy if exists "Company managers read alerts" on public.licitia_alert_preferences;
create policy "Company managers read alerts" on public.licitia_alert_preferences
  for select to authenticated using (organization_id = (select licitia_private.current_alert_manager_org()));

drop policy if exists "Company managers create alerts" on public.licitia_alert_preferences;
create policy "Company managers create alerts" on public.licitia_alert_preferences
  for insert to authenticated with check (
    organization_id = (select licitia_private.current_alert_manager_org())
    and recipient_user_id = (select auth.uid())
  );

drop policy if exists "Company managers update alerts" on public.licitia_alert_preferences;
create policy "Company managers update alerts" on public.licitia_alert_preferences
  for update to authenticated using (organization_id = (select licitia_private.current_alert_manager_org()))
  with check (organization_id = (select licitia_private.current_alert_manager_org())
    and recipient_user_id = (select auth.uid()));

drop policy if exists "Company managers read digest history" on public.licitia_alert_deliveries;
create policy "Company managers read digest history" on public.licitia_alert_deliveries
  for select to authenticated using (organization_id = (select licitia_private.current_alert_manager_org()));

-- Vista privada para la API del servidor. La cuenta destinataria debe conservar su
-- membresía y un correo confirmado. No se admite una dirección arbitraria.
create or replace view public.licitia_alert_recipients as
  select s.organization_id, s.departments, s.unspsc_codes, o.name as company_name, a.email
  from public.licitia_alert_preferences s
  join public.organizations o on o.id = s.organization_id
  join public.users p on p.organization_id = s.organization_id and p.auth_user_id = s.recipient_user_id
  join auth.users a on a.id = p.auth_user_id
  where s.enabled and o.is_active and o.deleted_at is null
    and p.role in ('owner', 'admin') and p.deleted_at is null and p.membership_verified_at is not null
    and a.deleted_at is null and (a.banned_until is null or a.banned_until <= now())
    and a.email_confirmed_at is not null and a.email <> '';
revoke all on public.licitia_alert_recipients from public, anon, authenticated;
grant select on public.licitia_alert_recipients to service_role;

notify pgrst, 'reload schema';
commit;
