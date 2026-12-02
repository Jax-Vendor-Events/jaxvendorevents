/* Real Postgres (PGlite 0.6 = PostgreSQL 19 in WASM) with the smallest set of Supabase stand-ins the
   migration and its RLS depend on: auth.users, auth.uid(), the three API roles, and the four member
   tables the site already had (profiles, admins, memberships, event_owners, apply_kits).
   qa/ is git-ignored; nothing here ships. */
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const MIGRATIONS = path.join(__dirname, '..', 'supabase', 'migrations');
const SQL_FILE = path.join(MIGRATIONS, '20261123_market_workspace.sql');
/* every migration in the repo, in name order: the same order scripts/supabase_migrate.py applies them */
const allSql = () => fs.readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort()
  .map(f => fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));

const STUBS = `
create schema if not exists auth;

create table auth.users (
  id uuid primary key,
  email text unique
);

-- Supabase's auth.uid(): the JWT's sub claim. Settable per statement via request.jwt.claims.
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(coalesce(
    current_setting('request.jwt.claim.sub', true),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  ), '')::uuid
$$;

create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;

-- the member tables the site already has (shapes taken from the code that reads them)
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text, business_name text, account_type text, prefs jsonb default '{}'::jsonb
);
create table public.admins (user_id uuid primary key references auth.users(id));
create table public.memberships (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  tier text not null,
  status text not null default 'active',
  starts_on date,
  "until" date,
  stripe_subscription_id text,
  created_at timestamptz not null default now()
);
create table public.event_owners (event_id text not null, user_id uuid not null);
create table public.apply_kits (
  user_id uuid primary key references auth.users(id) on delete cascade,
  business_name text, category text, description text, website text, instagram text,
  booth_size text, booth_other text, electricity boolean, tent boolean, price_range text,
  contact_email text, contact_phone text
);
`;

// Supabase grants these on every project; the migration only grants the public views and functions.
const GRANTS = `
grant usage on schema public, auth to anon, authenticated, service_role;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant select on all tables in schema public to anon;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to authenticated, anon, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant execute on all functions in schema public to anon, authenticated, service_role;
`;

async function freshDb(opts = {}) {
  const db = new PGlite();
  await db.exec(STUBS);
  for (const sql of allSql()) await db.exec(sql);
  if (opts.grants !== false) await db.exec(GRANTS);
  return db;
}

function claims(uid) {
  return uid
    ? `'{"sub":"${uid}","role":"authenticated"}'`
    : `'{"role":"anon"}'`;
}

async function as(db, uid, role = 'authenticated') {
  await db.exec(`reset role;\nset role ${role};\nset request.jwt.claims = ${claims(role === 'anon' ? null : uid)};`);
}

async function asAnon(db) {
  await db.exec(`reset role;\nset role anon;\nset request.jwt.claims = ${claims(null)};`);
}

async function asService(db) {
  await db.exec(`reset role;\nset role service_role;\nset request.jwt.claims = '{"role":"service_role"}';`);
}

/** back to the superuser the harness seeds with */
async function asRoot(db) {
  await db.exec('reset role;');
}

const IDS = {
  org: '00000000-0000-4000-8000-0000000000f1',
  vendorA: 'aaaaaaaa-0000-4000-8000-000000000001',
  vendorB: 'bbbbbbbb-0000-4000-8000-000000000002',
  vendorC: 'cccccccc-0000-4000-8000-000000000003',
  vendorD: 'dddddddd-0000-4000-8000-000000000004',
  pro: 'eeeeeeee-0000-4000-8000-000000000005',
};

const SEED = `
insert into auth.users (id, email) values
  ('${IDS.org}','hello@riversideevents.test'),
  ('${IDS.vendorA}','soap@sunrisesoap.test'),
  ('${IDS.vendorB}','pottery@clayandco.test'),
  ('${IDS.vendorC}','candles@waxworks.test'),
  ('${IDS.vendorD}','jams@oldgrove.test'),
  ('${IDS.pro}','pro@seasonvendor.test');

insert into public.profiles (id, full_name, business_name, account_type) values
  ('${IDS.org}','Riverside Events LLC','Riverside Events','organizer'),
  ('${IDS.vendorA}','Ana Rivera','Sunrise Soap Co','vendor'),
  ('${IDS.vendorB}','Ben Okafor','Clay & Co Pottery','vendor'),
  ('${IDS.vendorC}','Cara Diaz','Waxworks Candles','vendor'),
  ('${IDS.vendorD}','Dev Patel','Old Grove Jams','vendor'),
  ('${IDS.pro}','Priya Shah','Season Vendor','vendor');

-- Organizer Plus for the organizer, Vendor Pro for the season vendor, free for the rest
insert into public.memberships (user_id, tier, status, starts_on, "until") values
  ('${IDS.org}','organizer-plus','active', current_date - 5, current_date + 25),
  ('${IDS.pro}','vendor-pro','active', current_date - 2, current_date + 28);

insert into public.apply_kits (user_id, business_name, category, booth_size, electricity, tent, contact_email) values
  ('${IDS.vendorD}','Old Grove Jams','preserves','10x10', false, true, 'jams@oldgrove.test');
`;

module.exports = { freshDb, as, asAnon, asService, asRoot, IDS, SEED, SQL_FILE, allSql, STUBS, GRANTS };
