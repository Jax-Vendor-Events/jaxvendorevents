-- What a bare Postgres needs before supabase/migrations can apply (Nov 25 2026).
--
-- Nothing here is a Jax Vendor Events migration. These are the objects Supabase provides to every
-- project, plus the member tables the site already had before the market-workspace migration — the same
-- set qa/db_setup.cjs stubs for PGlite, so the real-database proof starts from the same base the tests
-- do. The migration files in supabase/migrations are applied on top of this, unmodified.
--
-- Safe to re-run (roles are guarded; the tables are `if not exists`).

-- ---- Supabase platform ---------------------------------------------------------------------------
create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key,
  email text unique
);

-- Supabase's auth.uid(): the JWT's sub claim, settable per statement through request.jwt.claims.
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(coalesce(
    current_setting('request.jwt.claim.sub', true),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  ), '')::uuid
$$;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end $$;

-- ---- the site's existing member tables (shapes taken from the code that reads them) --------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text, business_name text, account_type text, prefs jsonb default '{}'::jsonb
);
create table if not exists public.admins (user_id uuid primary key references auth.users(id));
-- the site's existing plan table, as it was before billing: the webhook adds stripe_subscription_id in
-- supabase/migrations/20261126_stripe_billing.sql, so it is deliberately absent here
create table if not exists public.memberships (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  tier text not null,
  status text not null default 'active',
  starts_on date,
  "until" date,
  created_at timestamptz not null default now()
);
create table if not exists public.event_owners (event_id text not null, user_id uuid not null);
create table if not exists public.apply_kits (
  user_id uuid primary key references auth.users(id) on delete cascade,
  business_name text, category text, description text, website text, instagram text,
  booth_size text, booth_other text, electricity boolean, tent boolean, price_range text,
  contact_email text, contact_phone text
);

-- Supabase grants these on every project; the migrations only grant the views and functions.
grant usage on schema public, auth to anon, authenticated, service_role;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant select on all tables in schema public to anon;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to authenticated, anon, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
