-- Retry safety for the Stripe webhook (Nov 25 2026)
--
-- Stripe delivers at least once and retries for up to three days, so the same event can arrive again
-- after a crash, a timeout or a 5xx, and events for one subscription can arrive out of order. The
-- fulfillment module (stripe-fulfill.js) makes every write idempotent; these columns are what lets it
-- tell "already done" from "started, never finished" instead of dropping a retry on the floor.
--
--   status        processing -> done, or failed with last_error (a retry is then allowed to re-run),
--                 or stale (superseded by a newer event for the same subscription/customer).
--   attempts      how many deliveries of this event id we have applied; 2+ means a retry did the work.
--   event_created Stripe's event.created, kept for the audit trail next to the ordering guard.
--   processed_at  when it reached done/stale.
--
-- stripe_subjects is the ordering guard: one row per Stripe subject (sub_…, cus_…) holding the newest
-- event.created applied for it. An older event that arrives late is recorded as stale and changes no
-- rows, so a slow checkout delivery cannot revive a plan that was cancelled after it.
--
-- Everything here is written by the service role only (RLS on, no policies), exactly like the rest of
-- the billing bookkeeping in 20261126_stripe_billing.sql.

alter table public.stripe_events
  add column if not exists status        text not null default 'done',
  add column if not exists attempts      int  not null default 1,
  add column if not exists last_error    text,
  add column if not exists event_created bigint,
  add column if not exists processed_at  timestamptz;

-- rows written before this migration are finished events, not ones in flight
alter table public.stripe_events alter column status set default 'done';

alter table public.stripe_events drop constraint if exists stripe_events_status_check;
alter table public.stripe_events add constraint stripe_events_status_check
  check (status in ('processing', 'done', 'failed', 'stale'));

create index if not exists stripe_events_status_idx on public.stripe_events (status, received_at desc);

create table if not exists public.stripe_subjects (
  subject       text primary key,
  last_event_at bigint not null,
  last_event_id text,
  updated_at    timestamptz not null default now()
);

alter table public.stripe_subjects enable row level security;
revoke all on public.stripe_subjects from anon, authenticated;
