-- Stripe fulfillment bookkeeping (Nov 25 2026)
--
-- The webhook (stripe-fulfill.js, mounted at POST /stripe/webhook) writes the memberships and paid
-- placements the plan gates already read. These three tables are what it needs to do that safely and
-- exactly once:
--
--   stripe_events    one row per Stripe event id: the duplicate-delivery guard. Inserted first; if the
--                    id is already there the delivery changes nothing.
--   stripe_customers the Stripe customer -> member mapping, so a subscription event that only carries
--                    the customer (or a cancellation that arrives without checkout metadata) still
--                    finds the right account.
--   site_data        the same JSON-document table scripts/db_sync.py already reads and writes. The
--                    webhook uses the 'paid' document for placement windows. It already exists in the
--                    live project; `if not exists` keeps this migration a no-op there.
--
-- All three are written by the service role only. RLS is on with no policies, so anon and authenticated
-- clients can never read or write them directly; memberships stay readable through the member's own RLS
-- and the plan gates read tiers through jve_has_tier()/my_plan().

create table if not exists public.site_data (
  key        text primary key,
  doc        jsonb not null default '{}'::jsonb,
  version    int   not null default 1,
  updated_by text,
  updated_at timestamptz not null default now()
);

create table if not exists public.stripe_events (
  event_id    text primary key,
  type        text not null,
  payload     jsonb,
  received_at timestamptz not null default now()
);

create table if not exists public.stripe_customers (
  customer_id text primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  created_at  timestamptz not null default now()
);
create index if not exists stripe_customers_user_idx on public.stripe_customers (user_id);

-- Which subscription a plan row is paid by. stripe-fulfill.js writes it on activation and resolves a
-- cancellation through it (so a member holding two plans keeps the other one), and the scheduled
-- reconciliation reads it to tell a paid plan from a manual grant. memberships is the site's existing
-- table, so this is the migration that has to add the column the billing code depends on: without it
-- every subscription event and every repair pass fails on a database created from these files.
alter table public.memberships add column if not exists stripe_subscription_id text;

-- One live row per member and plan. Stripe makes no ordering promise, so the subscription event and
-- the checkout event of the same purchase can be applied at the same moment; both would read "no row
-- for this plan" and insert one, and the member would hold the same plan twice. The index lets only
-- one such row exist, and activateMembership() reads the conflict as "another delivery got there
-- first" and applies the activation to that row instead. Expired rows are history and stay outside
-- the index, so a plan can be closed and bought again.
--
-- First make it true: where an earlier delivery already stacked rows, the newest one stays live and
-- the older duplicates become history, which is what a demotion would have done to them anyway.
update public.memberships m
   set status = 'expired',
       "until" = least(coalesce(m."until", current_date - 1), current_date - 1)
 where m.status <> 'expired'
   and exists (select 1 from public.memberships n
                where n.user_id = m.user_id and n.tier = m.tier and n.status <> 'expired'
                  and (n.created_at, n.id) > (m.created_at, m.id));

create unique index if not exists memberships_live_uniq
  on public.memberships (user_id, tier) where status <> 'expired';

alter table public.site_data        enable row level security;
alter table public.stripe_events    enable row level security;
alter table public.stripe_customers enable row level security;

revoke all on public.stripe_events from anon, authenticated;
revoke all on public.stripe_customers from anon, authenticated;
