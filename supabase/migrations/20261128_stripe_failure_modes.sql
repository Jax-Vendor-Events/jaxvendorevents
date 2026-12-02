-- Failure modes for the Stripe webhook (Nov 25 2026)
--
-- A delivery that can never succeed (a payment for a member row that does not exist, a value the column
-- cannot hold) must not occupy Stripe's retry loop for three days. stripe-fulfill.js classifies the
-- error when one is thrown:
--
--   permanent  the same input fails identically on every retry  -> status 'dead' straight away
--   transient  a dropped connection, a timeout, a deadlock     -> status 'failed', Stripe retries
--
-- A transient failure that outlives MAX_ATTEMPTS (5 by default) is also marked 'dead' so the loop ends
-- in a bounded number of attempts. `failure_kind` keeps which of the two it was, and `last_error` keeps
-- the message, so a dead event is explainable from the table alone.
--
-- Additive and idempotent: existing rows keep failure_kind null (they succeeded), and re-running the
-- migration is a no-op. RLS already covers stripe_events (20261126_stripe_billing.sql).

alter table public.stripe_events add column if not exists failure_kind text;

alter table public.stripe_events drop constraint if exists stripe_events_failure_kind_check;
alter table public.stripe_events add constraint stripe_events_failure_kind_check
  check (failure_kind is null or failure_kind in ('transient', 'permanent'));

alter table public.stripe_events drop constraint if exists stripe_events_status_check;
alter table public.stripe_events add constraint stripe_events_status_check
  check (status in ('processing', 'done', 'failed', 'stale', 'dead'));
