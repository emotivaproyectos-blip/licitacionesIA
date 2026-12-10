BEGIN;

-- =============================================================================
-- SINCRONIZACIÓN AUTOMÁTICA DE USUARIOS EN SUPABASE (auth.users -> public.users)
-- =============================================================================
-- Instalación y actualización transaccional para Supabase.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 1. TABLA: ORGANIZATIONS
CREATE TABLE IF NOT EXISTS public.organizations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    nit VARCHAR(20) NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL,
    phone VARCHAR(50),
    address TEXT,
    city VARCHAR(100),
    department VARCHAR(100),
    economic_sector VARCHAR(150),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_organizations_nit ON public.organizations(nit);

-- 2. TABLA: USERS
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    auth_user_id UUID UNIQUE, -- ID del usuario en auth.users
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    first_name VARCHAR(100) NOT NULL DEFAULT 'Usuario',
    last_name VARCHAR(100) NOT NULL DEFAULT '',
    email VARCHAR(255) NOT NULL UNIQUE,
    role VARCHAR(50) NOT NULL DEFAULT 'owner', -- 'owner', 'admin', 'member'
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_users_auth_id ON public.users(auth_user_id);
CREATE INDEX IF NOT EXISTS idx_users_org ON public.users(organization_id);

-- La afiliación la decide el servidor. El NIT declarado solo se usa al crear
-- un espacio nuevo y jamás para localizar una organización existente.
CREATE SCHEMA IF NOT EXISTS licitia_private;
REVOKE ALL ON SCHEMA licitia_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA licitia_private TO authenticated;

LOCK TABLE auth.users IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS membership_verified_at timestamptz;

CREATE TABLE IF NOT EXISTS licitia_private.organization_memberships_to_review (
    profile_id uuid PRIMARY KEY,
    previous_organization_id uuid NOT NULL,
    previous_role text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON licitia_private.organization_memberships_to_review FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION licitia_private.create_organization(
    account_email text, metadata jsonb, use_declared_nit boolean
)
RETURNS uuid LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    new_id uuid := gen_random_uuid();
    declared_nit text := btrim(metadata ->> 'nit');
    company_name text := left(coalesce(
        nullif(btrim(metadata ->> 'company_name'), ''),
        nullif(btrim(metadata ->> 'full_name'), ''),
        nullif(btrim(metadata ->> 'name'), ''),
        split_part(account_email, '@', 1)
    ), 255);
BEGIN
    IF use_declared_nit AND declared_nit ~ '^[0-9][0-9.-]{3,19}$' THEN
        INSERT INTO public.organizations (id, nit, name, email)
        VALUES (new_id, declared_nit, company_name, account_email)
        ON CONFLICT (nit) DO NOTHING;
        IF FOUND THEN
            RETURN new_id;
        END IF;
    END IF;

    INSERT INTO public.organizations (id, nit, name, email)
    VALUES (new_id, 'LC-' || left(replace(new_id::text, '-', ''), 17), company_name, account_email);
    RETURN new_id;
END;
$$;
REVOKE ALL ON FUNCTION licitia_private.create_organization(text, jsonb, boolean)
    FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION licitia_private.sync_account(account_id uuid, email text, metadata jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    contact_email text := coalesce(nullif(left(btrim(email), 255), ''), account_id::text || '@account.licitia.invalid');
    profile_email text := contact_email;
    org_id uuid;
BEGIN
    -- Una fila heredada con el mismo correo nunca se reutiliza como identidad.
    IF EXISTS (
        SELECT 1 FROM public.users AS profile
        WHERE lower(profile.email) = lower(contact_email) AND profile.auth_user_id IS DISTINCT FROM account_id
    ) THEN
        profile_email := account_id::text || '@account.licitia.invalid';
    END IF;

    UPDATE public.users AS profile
    SET email = profile_email, updated_at = now()
    WHERE profile.auth_user_id = account_id;

    IF NOT FOUND THEN
        org_id := licitia_private.create_organization(contact_email, metadata, true);
        INSERT INTO public.users (auth_user_id, organization_id, first_name, last_name, email, role, membership_verified_at)
        VALUES (
            account_id, org_id,
            left(coalesce(nullif(btrim(metadata ->> 'first_name'), ''), nullif(split_part(btrim(metadata ->> 'full_name'), ' ', 1), ''), 'Usuario'), 100),
            left(coalesce(nullif(btrim(metadata ->> 'last_name'), ''), ''), 100),
            profile_email, 'owner', now()
        );
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION licitia_private.sync_account(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION licitia_private.handle_new_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM licitia_private.sync_account(NEW.id, NEW.email, NEW.raw_user_meta_data);
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION licitia_private.handle_new_user() FROM PUBLIC, anon, authenticated;

-- El esquema anterior permitía cambiar el contacto de la organización y el
-- rol, por lo que ni siquiera una coincidencia de correo prueba el vínculo.
-- El administrador puede revisar la tabla privada y reasignar el perfil a la
-- organización original con un rol confirmado y membership_verified_at.
-- Los datos de la organización anterior permanecen en su espacio original.
DO $$
DECLARE
    member record;
    account record;
    org_id uuid;
BEGIN
    FOR member IN
        SELECT p.id, p.organization_id, p.role, a.id AS account_id, a.email, a.raw_user_meta_data
        FROM public.users AS p JOIN auth.users AS a ON a.id = p.auth_user_id
        WHERE p.membership_verified_at IS NULL AND p.deleted_at IS NULL
    LOOP
        INSERT INTO licitia_private.organization_memberships_to_review (profile_id, previous_organization_id, previous_role)
        VALUES (member.id, member.organization_id, member.role)
        ON CONFLICT (profile_id) DO NOTHING;

        org_id := licitia_private.create_organization(
            coalesce(nullif(left(btrim(member.email), 255), ''), member.account_id::text || '@account.licitia.invalid'),
            member.raw_user_meta_data, false
        );
        UPDATE public.users
        SET organization_id = org_id, role = 'owner', membership_verified_at = now(), updated_at = now()
        WHERE id = member.id;
    END LOOP;

    FOR account IN
        SELECT a.id, a.email, a.raw_user_meta_data FROM auth.users AS a
        WHERE NOT EXISTS (SELECT 1 FROM public.users AS p WHERE p.auth_user_id = a.id)
    LOOP
        PERFORM licitia_private.sync_account(account.id, account.email, account.raw_user_meta_data);
    END LOOP;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT OR UPDATE OF email ON auth.users
    FOR EACH ROW EXECUTE FUNCTION licitia_private.handle_new_user();
-- Sin CASCADE. Si hay otro disparador personalizado que dependa de la
-- función anterior, la migración se detiene en vez de dejarlo activo.
DROP FUNCTION IF EXISTS public.handle_new_user();

CREATE OR REPLACE FUNCTION licitia_private.current_organization_id()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT p.organization_id
    FROM public.users AS p
    JOIN public.organizations AS org ON org.id = p.organization_id
    WHERE p.auth_user_id = (SELECT auth.uid()) AND p.membership_verified_at IS NOT NULL
      AND p.deleted_at IS NULL AND org.deleted_at IS NULL AND org.is_active
$$;
REVOKE ALL ON FUNCTION licitia_private.current_organization_id() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION licitia_private.current_organization_id() TO authenticated;

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.organizations, public.users FROM PUBLIC, anon, authenticated;
REVOKE INSERT (auth_user_id, organization_id, role, membership_verified_at),
       UPDATE (auth_user_id, organization_id, role, membership_verified_at)
    ON public.users FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.organizations, public.users TO authenticated;
GRANT UPDATE (first_name, last_name) ON public.users TO authenticated;

DROP POLICY IF EXISTS "Users can read own profile and org members" ON public.users;
DROP POLICY IF EXISTS "Users can update own profile" ON public.users;
DROP POLICY IF EXISTS "Users can insert own profile" ON public.users;
DROP POLICY IF EXISTS "LicitIA verified profile read boundary" ON public.users;
DROP POLICY IF EXISTS "LicitIA verified profile write boundary" ON public.users;
CREATE POLICY "Users can read own profile and org members" ON public.users
    FOR SELECT TO authenticated USING (true);
CREATE POLICY "LicitIA verified profile read boundary" ON public.users AS RESTRICTIVE
    FOR SELECT TO authenticated USING (
        deleted_at IS NULL AND (
            auth_user_id = (SELECT auth.uid()) OR
            (membership_verified_at IS NOT NULL AND organization_id = (SELECT licitia_private.current_organization_id()))
        )
    );
CREATE POLICY "Users can update own profile" ON public.users
    FOR UPDATE TO authenticated USING (auth_user_id = (SELECT auth.uid()))
    WITH CHECK (auth_user_id = (SELECT auth.uid()));
CREATE POLICY "LicitIA verified profile write boundary" ON public.users AS RESTRICTIVE
    FOR UPDATE TO authenticated USING (auth_user_id = (SELECT auth.uid()) AND deleted_at IS NULL)
    WITH CHECK (auth_user_id = (SELECT auth.uid()) AND deleted_at IS NULL);

DROP POLICY IF EXISTS "Users can view their organization" ON public.organizations;
DROP POLICY IF EXISTS "Users can update their organization" ON public.organizations;
DROP POLICY IF EXISTS "Authenticated users can create organizations" ON public.organizations;
DROP POLICY IF EXISTS "LicitIA verified organization boundary" ON public.organizations;
CREATE POLICY "Users can view their organization" ON public.organizations
    FOR SELECT TO authenticated USING (true);
CREATE POLICY "LicitIA verified organization boundary" ON public.organizations AS RESTRICTIVE
    FOR ALL TO authenticated USING (id = (SELECT licitia_private.current_organization_id()))
    WITH CHECK (id = (SELECT licitia_private.current_organization_id()));

-- Tablas de negocio por empresa del esquema base, si existen en el proyecto.
DO $$
DECLARE
    tenant_table text;
BEGIN
    FOREACH tenant_table IN ARRAY ARRAY['financial_profiles', 'company_experiences', 'compatibility_evaluations', 'submission_checklists']
    LOOP
        IF to_regclass(format('public.%I', tenant_table)) IS NOT NULL THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tenant_table);
            EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', tenant_table);
            EXECUTE format('DROP POLICY IF EXISTS "LicitIA verified company membership" ON public.%I', tenant_table);
            EXECUTE format('DROP POLICY IF EXISTS "LicitIA verified company data boundary" ON public.%I', tenant_table);
            EXECUTE format('CREATE POLICY "LicitIA verified company membership" ON public.%I FOR ALL TO authenticated USING (true)', tenant_table);
            EXECUTE format(
                'CREATE POLICY "LicitIA verified company data boundary" ON public.%I AS RESTRICTIVE FOR ALL TO authenticated
                 USING (organization_id = (SELECT licitia_private.current_organization_id()))
                 WITH CHECK (organization_id = (SELECT licitia_private.current_organization_id()))', tenant_table
            );
        END IF;
    END LOOP;
END;
$$;

COMMIT;
