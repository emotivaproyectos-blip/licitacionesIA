-- Contratos, cobros y checklist de cada cuenta de LicitIA.
begin;

create table if not exists public.licitia_contract_workspaces (
  user_id uuid primary key references auth.users(id) on delete cascade,
  revision integer not null default 1 check (revision > 0),
  contracts jsonb not null default '[]'::jsonb check (jsonb_typeof(contracts) = 'array')
);

alter table public.licitia_contract_workspaces enable row level security;
revoke all on public.licitia_contract_workspaces from public, anon, authenticated;
grant select, insert on public.licitia_contract_workspaces to authenticated;
grant update (revision, contracts) on public.licitia_contract_workspaces to authenticated;

drop policy if exists "Read own contract workspace" on public.licitia_contract_workspaces;
create policy "Read own contract workspace"
  on public.licitia_contract_workspaces for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "Create own contract workspace" on public.licitia_contract_workspaces;
create policy "Create own contract workspace"
  on public.licitia_contract_workspaces for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists "Edit own contract workspace" on public.licitia_contract_workspaces;
create policy "Edit own contract workspace"
  on public.licitia_contract_workspaces for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

insert into storage.buckets (id, name, public, file_size_limit)
values ('licitia-contract-supports', 'licitia-contract-supports', false, 15728640)
on conflict (id) do nothing;

do $$
begin
  if exists (select 1 from storage.buckets where id = 'licitia-contract-supports' and public) then
    raise exception 'The LicitIA contract support bucket must be private';
  end if;
end;
$$;

-- Las políticas permisivas de otros módulos no pueden exponer este bucket.
drop policy if exists "Isolate contract supports by account" on storage.objects;
create policy "Isolate contract supports by account"
  on storage.objects as restrictive for all
  using (
    bucket_id <> 'licitia-contract-supports'
    or (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id <> 'licitia-contract-supports'
    or (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "Upload own contract supports" on storage.objects;
create policy "Upload own contract supports"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'licitia-contract-supports'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "Read own contract supports" on storage.objects;
create policy "Read own contract supports"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'licitia-contract-supports'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

commit;
