-- Instalar tras configurar licitia_alerts_api_url y licitia_alerts_token en Supabase Vault.
-- Supabase Cron usa UTC. 11:30 UTC equivale a 06:30 en Colombia durante todo el año.
begin;
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create or replace function licitia_private.run_daily_email_alerts()
returns bigint language plpgsql set search_path = '' as $$
declare
  api_url text;
  api_token text;
begin
  select decrypted_secret into api_url from vault.decrypted_secrets where name = 'licitia_alerts_api_url';
  select decrypted_secret into api_token from vault.decrypted_secrets where name = 'licitia_alerts_token';
  if api_url is null or api_url !~ '^https://[A-Za-z0-9.-]+/?$' or coalesce(length(api_token), 0) < 32 then
    raise exception 'Faltan los secretos de alertas en Supabase Vault';
  end if;
  return net.http_post(
    url := rtrim(api_url, '/') || '/api/v1/alerts/send-digest',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || api_token),
    timeout_milliseconds := 120000
  );
end;
$$;
revoke all on function licitia_private.run_daily_email_alerts() from public, anon, authenticated;

select cron.schedule('licitia-alertas-minima-cuantia', '30,45 11 * * *', 'select licitia_private.run_daily_email_alerts()');
select cron.schedule('licitia-alertas-minima-cuantia-reintentos', '0,15,30 12 * * *', 'select licitia_private.run_daily_email_alerts()');
commit;
