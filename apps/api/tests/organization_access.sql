\set ON_ERROR_STOP on
-- Ejecutar únicamente en PostgreSQL desechable, sin tablas de la aplicación.
DO $$
BEGIN
    IF to_regclass('auth.users') IS NOT NULL OR to_regclass('public.organizations') IS NOT NULL THEN
        RAISE EXCEPTION 'La prueba requiere una base vacía y desechable';
    END IF;
END;
$$;

CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO authenticated;
CREATE TABLE auth.users (
    id uuid PRIMARY KEY,
    email text,
    email_confirmed_at timestamptz,
    raw_user_meta_data jsonb
);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

\ir ../app/db/supabase_users_sync.sql

INSERT INTO auth.users VALUES
    ('10000000-0000-0000-0000-000000000001', 'titular@example.invalid', now(), '{"nit":"900555000","company_name":"Empresa A"}'),
    ('10000000-0000-0000-0000-000000000002', 'otra-cuenta@example.invalid', now(), '{"nit":"900555000","company_name":"Empresa B","role":"admin"}'),
    ('10000000-0000-0000-0000-000000000003', 'miembro@example.invalid', now(), '{"nit":"900111000","company_name":"Empresa C"}'),
    ('10000000-0000-0000-0000-000000000004', 'contacto-heredado@example.invalid', now(), '{"nit":"900444000","company_name":"Empresa D"}');

UPDATE auth.users
SET raw_user_meta_data = '{"nit":"900555000","role":"member"}'
WHERE email = 'otra-cuenta@example.invalid';
UPDATE auth.users
SET email = 'nueva-cuenta@example.invalid'
WHERE email = 'otra-cuenta@example.invalid';

DO $$
BEGIN
    IF (SELECT count(DISTINCT organization_id) FROM public.users) <> 4 THEN
        RAISE EXCEPTION 'El registro debe aprovisionar cuatro espacios independientes';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.users
        WHERE email = 'nueva-cuenta@example.invalid' AND role = 'owner'
    ) THEN
        RAISE EXCEPTION 'El correo debe sincronizarse y el rol procede del servidor';
    END IF;
    IF has_column_privilege('authenticated', 'public.users', 'organization_id', 'UPDATE')
       OR has_column_privilege('authenticated', 'public.users', 'role', 'UPDATE')
       OR has_table_privilege('authenticated', 'public.organizations', 'INSERT')
       OR has_schema_privilege('anon', 'licitia_private', 'USAGE') THEN
        RAISE EXCEPTION 'Permisos excesivos sobre afiliaciones';
    END IF;
END;
$$;

-- Simula, con autoridad de administración, vínculos sin validar de la versión anterior.
UPDATE public.users SET membership_verified_at = NULL
WHERE email = 'contacto-heredado@example.invalid';
UPDATE public.users
SET organization_id = (SELECT organization_id FROM public.users WHERE email = 'titular@example.invalid'),
    membership_verified_at = NULL, role = 'admin'
WHERE email = 'nueva-cuenta@example.invalid';

CREATE TABLE public.financial_profiles (
    organization_id uuid PRIMARY KEY REFERENCES public.organizations(id),
    value integer NOT NULL
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.financial_profiles TO anon, authenticated;
INSERT INTO public.financial_profiles
SELECT organization_id, 123 FROM public.users WHERE email = 'titular@example.invalid';

\ir ../app/db/supabase_users_sync.sql
\ir ../app/db/supabase_users_sync.sql

DO $$
BEGIN
    IF (SELECT count(DISTINCT organization_id) FROM public.users) <> 4
       OR (SELECT count(*) FROM licitia_private.organization_memberships_to_review) <> 2 THEN
        RAISE EXCEPTION 'La migración debe conservar cuentas verificadas y registrar cada afiliación anterior';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.users AS p JOIN public.organizations AS org ON org.id = p.organization_id
        WHERE p.email = 'titular@example.invalid' AND org.nit = '900555000'
          AND p.membership_verified_at IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'La empresa aprovisionada bajo las nuevas reglas debe conservarse';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.organizations WHERE nit = '900444000')
       OR EXISTS (
           SELECT 1 FROM public.users AS p JOIN public.organizations AS org ON org.id = p.organization_id
           WHERE p.email = 'contacto-heredado@example.invalid' AND org.nit = '900444000'
       ) THEN
        RAISE EXCEPTION 'El correo de contacto anterior no debe aprobar automáticamente la afiliación';
    END IF;
END;
$$;

-- Una afiliación asignada explícitamente por un administrador sí se conserva.
UPDATE public.users
SET organization_id = (SELECT organization_id FROM public.users WHERE email = 'titular@example.invalid'),
    membership_verified_at = now(), role = 'member'
WHERE email = 'miembro@example.invalid';

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '10000000-0000-0000-0000-000000000002', false);
DO $$
BEGIN
    IF (SELECT count(*) FROM public.organizations) <> 1
       OR (SELECT count(*) FROM public.users) <> 1
       OR EXISTS (SELECT 1 FROM public.financial_profiles)
       OR EXISTS (SELECT 1 FROM public.organizations WHERE nit = '900555000') THEN
        RAISE EXCEPTION 'La cuenta aislada debe ver únicamente su espacio y sus datos';
    END IF;
    UPDATE public.users SET first_name = 'Nombre actualizado'
    WHERE auth_user_id = auth.uid();
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La cuenta debe poder actualizar su nombre';
    END IF;
END;
$$;

SELECT set_config('request.jwt.claim.sub', '10000000-0000-0000-0000-000000000003', false);
DO $$
BEGIN
    IF (SELECT count(*) FROM public.organizations WHERE nit = '900555000') <> 1
       OR (SELECT count(*) FROM public.users) <> 2
       OR (SELECT count(*) FROM public.financial_profiles) <> 1 THEN
        RAISE EXCEPTION 'Un miembro autorizado debe ver los datos de su organización';
    END IF;
END;
$$;
RESET ROLE;
\echo 'Verificado: alta, aislamiento, afiliación administrativa y migración repetible.'
