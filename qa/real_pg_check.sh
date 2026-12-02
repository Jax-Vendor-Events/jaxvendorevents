#!/usr/bin/env bash
# real_pg_check.sh — the reconciliation proof against a real Postgres (Nov 25 2026).
#
# Creates a database, applies qa/pg_bootstrap.sql (the Supabase platform objects and the member tables the
# site already had) and then every file in supabase/migrations, in name order, exactly as
# scripts/supabase_migrate.py would. Seeds the first-purchase gap plus a comp, a paused plan and an unpaid
# session, then runs the real scripts/stripe_reconcile.js twice with only the network boundary replaced
# (qa/stripe_http_stub.cjs answers api.stripe.com from a fixture). Asserts the rows the plan gates read.
# Finally it applies one purchase as two deliveries on two connections at once, and drives the
# interleaving that used to stack two active rows for one plan, so the memberships_live_uniq index is
# proved against the race it exists for and not just against sequential calls.
#
#   PGBIN=/path/to/postgres/bin PGPORT=55432 qa/real_pg_check.sh
#   … needs the pg node package on NODE_PATH (the workflow installs it with --prefix).
set -uo pipefail

PGBIN=${PGBIN:-/tmp/pgsql/usr/lib/postgresql/16/bin}
PGDATA=${PGDATA:-/tmp/pgdata}
PGPORT=${PGPORT:-55432}
export PATH="$PGBIN:$PATH"
export LD_LIBRARY_PATH=${LD_LIBRARY_PATH:-/tmp/pgsql/usr/lib/x86_64-linux-gnu}
export NODE_PATH=${NODE_PATH:-/tmp/pgnode/node_modules}
# one clock for the database, node and the date arithmetic below
export PGTZ=UTC TZ=UTC
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DB=jve
URL="postgres://postgres@127.0.0.1:$PGPORT/$DB"
ADMIN="postgres://postgres@127.0.0.1:$PGPORT/postgres"

BUYER=11111111-1111-4111-8111-111111111111
COMP=22222222-2222-4222-8222-222222222222
PAUSED=33333333-3333-4333-8333-333333333333
UNPAID=44444444-4444-4444-8444-444444444444
GRACE=77777777-7777-4777-8777-777777777777

pass=0 fail=0
check() { # name got want
  if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "PASS  $1";
  else fail=$((fail+1)); echo "FAIL  $1 -> got [$2] want [$3]"; fi
}
q() { psql "$URL" -Atq -c "$1"; }
# the last JSON line of a run (the CLI prints one change line per repair, then the summary), as key=value
summary() {
  node -e 'const fs=require("fs");const l=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(x=>x.startsWith("{"));for(const [k,v] of Object.entries(JSON.parse(l[l.length-1])))console.log(k+"="+v)' "$1"
}
field() { summary "$1" | sed -n "s/^$2=//p"; }

echo "=== postgres"
pg_ctl -D "$PGDATA" status >/dev/null 2>&1 || \
  pg_ctl -D "$PGDATA" -o "-p $PGPORT -k /tmp -c listen_addresses=127.0.0.1" -l /tmp/pg.log start >/dev/null
pg_isready -h 127.0.0.1 -p "$PGPORT" >/dev/null || { echo "no postgres on $PGPORT"; exit 1; }
psql "$ADMIN" -q -c "drop database if exists $DB" -c "create database $DB"
echo "fresh database $DB on $(q 'select version()')"

echo "=== bootstrap + the repo's own migrations"
psql "$URL" -q -v ON_ERROR_STOP=1 -f "$ROOT/qa/pg_bootstrap.sql" || { echo "bootstrap failed"; exit 1; }
for f in "$ROOT"/supabase/migrations/*.sql; do
  printf 'applying %s ... ' "$(basename "$f")"
  if psql "$URL" -q -v ON_ERROR_STOP=1 -f "$f" 2>/tmp/mig.err; then echo ok; else echo FAILED; cat /tmp/mig.err; exit 1; fi
done
check "the billing tables the CLI writes exist" \
  "$(q "select to_regclass('public.stripe_events') is not null and to_regclass('public.stripe_customers') is not null and to_regclass('public.stripe_subjects') is not null and to_regclass('public.site_data') is not null and to_regclass('public.automation_runs') is not null")" "t"
check "the billing migration adds the subscription column the webhook writes" \
  "$(q "select data_type from information_schema.columns
         where table_schema='public' and table_name='memberships' and column_name='stripe_subscription_id'")" "text"

# the files say every statement is safe to re-run; supabase_migrate.py --force relies on it
echo "=== re-applying every migration"
tables_before=$(q "select count(*) from pg_tables where schemaname='public'")
reapply=0
for f in "$ROOT"/supabase/migrations/*.sql; do
  psql "$URL" -q -v ON_ERROR_STOP=1 -f "$f" 2>/tmp/mig2.err || { reapply=1; echo "  $(basename "$f") FAILED"; cat /tmp/mig2.err; }
done
check "every migration re-applies cleanly and creates nothing a second time" \
  "$reapply/$(q "select count(*) from pg_tables where schemaname='public'")" "0/$tables_before"

# ---- seed: the gap, a comp, a paused plan, an unpaid session --------------------------------------
psql "$URL" -q -v ON_ERROR_STOP=1 <<SQL
insert into auth.users (id, email) values
  ('$BUYER','buyer@first.test'), ('$COMP','comp@manual.test'),
  ('$PAUSED','paused@plan.test'), ('$UNPAID','unpaid@async.test'), ('$GRACE','grace@retry.test');

insert into public.profiles (id, full_name, business_name, account_type) values
  ('$BUYER','Bea First','First Light Soap','vendor'), ('$COMP','Cal Comp','Comp Candle Co','vendor'),
  ('$PAUSED','Pia Pause','Pause Pottery','vendor'), ('$UNPAID','Una Unpaid','Unpaid Jams','vendor'),
  ('$GRACE','Gia Grace','Grace Goods','vendor');

-- the comp: a live plan with no subscription behind it, and a customer mapping but no subscriptions
insert into public.memberships (user_id, tier, status, starts_on, "until")
  values ('$COMP','vendor-pro','active', current_date - 3, current_date + 27);
insert into public.stripe_customers (customer_id, user_id) values ('cus_comp','$COMP');

-- a plan our side thinks is live while Stripe says its subscription is paused
insert into public.memberships (user_id, tier, status, starts_on, "until", stripe_subscription_id)
  values ('$PAUSED','vendor-pro','active', current_date - 9, null, 'sub_paused');
insert into public.stripe_customers (customer_id, user_id) values ('cus_paused','$PAUSED');

-- a plan Stripe has been retrying for two days: still inside its grace window, so it keeps working
insert into public.memberships (user_id, tier, status, starts_on, "until", stripe_subscription_id, past_due_since)
  values ('$GRACE','vendor-pro','active', current_date - 10, current_date + 5, 'sub_grace', current_date - 2);
insert into public.stripe_customers (customer_id, user_id) values ('cus_grace','$GRACE');

-- that plan's access window, which the demotion has to clear
insert into public.site_data (key, doc, version, updated_by) values ('paid', jsonb_build_object(
  'featured_events','[]'::jsonb,'deadline_spotlights','[]'::jsonb,'organizer_plus','[]'::jsonb,
  'directory_sponsor','[]'::jsonb,'newsletter_sponsors','[]'::jsonb,'featured_vendors','[]'::jsonb,
  'vendor_pro', jsonb_build_array(jsonb_build_object(
    'tier','vendor-pro','user_id','$PAUSED',
    'from',to_char(current_date - 9,'YYYY-MM-DD'),'until',to_char(current_date + 21,'YYYY-MM-DD'),
    'stripe_session_id',null,'stripe_subscription_id','sub_paused'))
), 1, 'seed');
SQL

check "the gap is real: the buyer has no plan, no mapping and no delivery" \
  "$(q "select (select count(*) from public.memberships where user_id='$BUYER')
          || '/' || (select count(*) from public.stripe_customers where user_id='$BUYER')
          || '/' || (select count(*) from public.stripe_events e where e.payload->>'client_reference_id'='$BUYER')")" \
  "0/0/0"
COMP_BEFORE=$(q "select status||'|'||to_char(\"until\",'YYYY-MM-DD') from public.memberships where user_id='$COMP'")
PAUSED_BEFORE=$(q "select status||'|'||coalesce(to_char(\"until\",'YYYY-MM-DD'),'none') from public.memberships where user_id='$PAUSED'")
check "the comp and the paused plan start active" "$COMP_BEFORE|$PAUSED_BEFORE" \
  "active|$(q "select to_char(current_date + 27,'YYYY-MM-DD')")|active|none"

# ---- the Stripe side, at the HTTP boundary only ---------------------------------------------------
NOW=$(date -u +%s)
cat > /tmp/stripe_fixture.json <<JSON
{
  "checkouts": [
    { "id": "cs_first_repair", "object": "checkout.session", "mode": "subscription", "created": $NOW,
      "payment_status": "paid", "amount_total": 600, "currency": "usd", "customer": "cus_first",
      "subscription": "sub_first", "client_reference_id": "$BUYER", "metadata": { "tier": "vendor-pro" } },
    { "id": "cs_unpaid_async", "object": "checkout.session", "mode": "subscription", "created": $NOW,
      "payment_status": "unpaid", "amount_total": 2900, "currency": "usd", "customer": "cus_unpaid",
      "subscription": "sub_unpaid", "client_reference_id": "$UNPAID", "metadata": { "tier": "organizer-plus" } }
  ],
  "subscriptions": {
    "cus_first": [ { "id": "sub_first", "object": "subscription", "customer": "cus_first", "status": "active",
                     "created": $NOW, "metadata": {},
                     "items": { "data": [ { "price": { "id": "price_pro", "unit_amount": 600 } } ] } } ],
    "cus_comp": [],
    "cus_paused": [ { "id": "sub_paused", "object": "subscription", "customer": "cus_paused", "status": "paused",
                      "created": $NOW, "metadata": {},
                      "items": { "data": [ { "price": { "id": "price_pro", "unit_amount": 600 } } ] } } ],
    "cus_grace": [ { "id": "sub_grace", "object": "subscription", "customer": "cus_grace", "status": "past_due",
                     "created": $NOW, "metadata": {},
                     "items": { "data": [ { "price": { "id": "price_pro", "unit_amount": 600 } } ] } } ]
  }
}
JSON

run_reconcile() { # log calls
  env SUPABASE_DB_URL="$URL" STRIPE_SECRET_KEY=sk_test_local_stub \
      STRIPE_STUB_FILE=/tmp/stripe_fixture.json STRIPE_STUB_CALLS="$2" \
      node --require "$ROOT/qa/stripe_http_stub.cjs" "$ROOT/scripts/stripe_reconcile.js" >"$1" 2>&1
}

echo "=== first reconcile run"
run_reconcile /tmp/reconcile_run1.log /tmp/stripe_calls_1.json; RUN1=$?
sed 's/^/  | /' /tmp/reconcile_run1.log
check "the CLI exits 0" "$RUN1" "0"
check "one run repairs two things: the checkout and the paused plan" "$(field /tmp/reconcile_run1.log changed)" "2"
check "nothing failed" "$(field /tmp/reconcile_run1.log failures)" "0"
check "the run reports itself ok" "$(field /tmp/reconcile_run1.log ok)" "true"
check "only the paid checkout was considered (the unpaid one is left for its payment)" \
  "$(field /tmp/reconcile_run1.log checkouts)" "1"
check "the checkout repair is reported" \
  "$(grep -c '^changed recover-checkout .*cs_first_repair' /tmp/reconcile_run1.log || true)" "1"
check "the paused plan’s demotion is reported" \
  "$(grep -c '^changed demote-membership .*sub_paused' /tmp/reconcile_run1.log || true)" "1"

echo "=== what the run wrote"
check "the member is on the plan the checkout bought" \
  "$(q "select status||'|'||tier||'|'||coalesce(stripe_subscription_id,'-')||'|'||coalesce(to_char(\"until\",'YYYY-MM-DD'),'none')||'|'||case when starts_on=current_date then 'today' else 'other' end from public.memberships where user_id='$BUYER'")" \
  "active|vendor-pro|sub_first|none|today"
check "exactly one membership row (nothing stacked)" \
  "$(q "select count(*) from public.memberships where user_id='$BUYER'")" "1"
check "the plan's access window is live for 30 days" \
  "$(q "select count(*) from public.site_data d, jsonb_array_elements(d.doc->'vendor_pro') e
         where d.key='paid' and e->>'user_id'='$BUYER' and e->>'stripe_subscription_id'='sub_first'
           and (e->>'until')::date = current_date + 30")" "1"
check "exactly one window for the checkout" \
  "$(q "select count(*) from public.site_data d, jsonb_array_elements(d.doc->'vendor_pro') e
         where d.key='paid' and e->>'user_id'='$BUYER'")" "1"
check "the customer mapping was created" \
  "$(q "select user_id from public.stripe_customers where customer_id='cus_first'")" "$BUYER"
check "the idempotency marker is recorded done" \
  "$(q "select status from public.stripe_events where event_id='reconcile:checkout:cs_first_repair'")" "done"
check "the marker is the only one" \
  "$(q "select count(*) from public.stripe_events where event_id like 'reconcile:checkout:%'")" "1"
check "the plan gate agrees the member has Vendor Pro" \
  "$(q "set request.jwt.claims = '{\"sub\":\"$BUYER\"}'; select public.jve_has_tier('vendor-pro')")" "t"

echo "=== the other seeds"
check "the comp is untouched" \
  "$(q "select status||'|'||to_char(\"until\",'YYYY-MM-DD') from public.memberships where user_id='$COMP'")" "$COMP_BEFORE"
check "the comp is not reported as a skip" \
  "$(grep -c "^skipped.*$COMP" /tmp/reconcile_run1.log || true)" "0"
check "the comp is not reported as a change" \
  "$(grep -c "^changed.*$COMP" /tmp/reconcile_run1.log || true)" "0"
check "the paused plan is ended, from yesterday" \
  "$(q "select status||'|'||to_char(\"until\",'YYYY-MM-DD') from public.memberships where user_id='$PAUSED'")" \
  "expired|$(date -u -d yesterday +%F)"
check "the paused plan’s window is cleared" \
  "$(q "select count(*) from public.site_data d, jsonb_array_elements(d.doc->'vendor_pro') e
         where d.key='paid' and e->>'user_id'='$PAUSED'")" "0"
check "the unpaid session bought nothing" \
  "$(q "select (select count(*) from public.memberships where user_id='$UNPAID')
          || '/' || (select count(*) from public.stripe_customers where user_id='$UNPAID')
          || '/' || (select count(*) from public.stripe_events where event_id='reconcile:checkout:cs_unpaid_async')")" \
  "0/0/0"
check "nothing left the machine: every call was a stubbed Stripe endpoint with the local key" \
  "$(node -e 'const c=require("/tmp/stripe_calls_1.json");
     const ok=c.length===5 && c.every(x=>x.path==="/v1/checkout/sessions"||x.path==="/v1/subscriptions") &&
       c.every(x=>x.auth==="Bearer sk_test_local_stub");
     console.log(ok?"stubbed":"unexpected "+JSON.stringify(c))')" "stubbed"
check "the checkout sweep asked for completed sessions in a window" \
  "$(node -e 'const c=require("/tmp/stripe_calls_1.json").filter(x=>x.path==="/v1/checkout/sessions")[0];
     console.log(c && c.query.status==="complete" && Number(c.query["created[gte]"])>0 ? "windowed" : "no")')" "windowed"

echo "=== second reconcile run"
run_reconcile /tmp/reconcile_run2.log /tmp/stripe_calls_2.json; RUN2=$?
sed 's/^/  | /' /tmp/reconcile_run2.log
check "the second run exits 0" "$RUN2" "0"
check "the second run reports zero changes" "$(field /tmp/reconcile_run2.log changed)" "0"
check "the second run fails nothing" "$(field /tmp/reconcile_run2.log failures)" "0"
check "the marker was not written again" \
  "$(q "select count(*) from public.stripe_events where event_id like 'reconcile:checkout:%'")" "1"
check "no second membership row" \
  "$(q "select count(*) from public.memberships where user_id='$BUYER'")" "1"
check "no second window" \
  "$(q "select count(*) from public.site_data d, jsonb_array_elements(d.doc->'vendor_pro') e
         where d.key='paid' and e->>'user_id'='$BUYER'")" "1"
check "the comp is still untouched" \
  "$(q "select status||'|'||to_char(\"until\",'YYYY-MM-DD') from public.memberships where user_id='$COMP'")" "$COMP_BEFORE"
check "the paused plan is still ended" \
  "$(q "select status from public.memberships where user_id='$PAUSED'")" "expired"
check "both passes were recorded in automation_runs" \
  "$(q "select string_agg(changed::text, ',' order by ran_at) from public.automation_runs where job='stripe_reconcile'")" "2,0"

# ---- a declined renewal: grace keeps the plan, the deadline then closes it --------------------------
echo "=== a declined renewal"
check "a plan past due inside its grace window is left live and untouched" \
  "$(q "select status||'|'||to_char(\"until\",'YYYY-MM-DD')||'|'||to_char(past_due_since,'YYYY-MM-DD')
        from public.memberships where user_id='$GRACE'")" \
  "active|$(date -u -d '+5 days' +%F)|$(date -u -d '-2 days' +%F)"
check "the pass repaired nothing for a plan inside its window" \
  "$(grep -c \"^changed.*$GRACE\" /tmp/reconcile_run2.log || true)" "0"
check "the plan gate still opens the plan during grace" \
  "$(q "set request.jwt.claims = '{\"sub\":\"$GRACE\"}'; select public.jve_has_tier('vendor-pro')")" "t"

psql "$URL" -q -c "update public.memberships
  set past_due_since = current_date - 9, \"until\" = current_date - 2 where user_id='$GRACE'"
check "the database closes the plan the day after the window, with no pass run" \
  "$(q "set request.jwt.claims = '{\"sub\":\"$GRACE\"}'; select public.jve_has_tier('vendor-pro')")" "f"
run_reconcile /tmp/reconcile_grace.log /tmp/stripe_calls_grace.json; GRACE_RUN=$?
sed 's/^/  | /' /tmp/reconcile_grace.log
check "the grace pass exits 0 and records one demotion" \
  "$GRACE_RUN/$(field /tmp/reconcile_grace.log changed)" "0/1"
check "the lapsed plan is expired, from yesterday" \
  "$(q "select status||'|'||to_char(\"until\",'YYYY-MM-DD') from public.memberships where user_id='$GRACE'")" \
  "expired|$(date -u -d yesterday +%F)"

# ---- one purchase, two deliveries at once ------------------------------------------------------------------
cat > /tmp/concurrent_delivery.cjs <<'JS'
/* Two deliveries for one purchase, applied at the same moment on two connections, plus the interleaving
   that stacked two active rows before memberships_live_uniq: both transactions read "no row for this
   plan", both insert, the first commits. */
const { Client } = require('pg');
const FULFILL = require(process.env.REPO + '/stripe-fulfill.js');
const URL = process.env.SUPABASE_DB_URL;
const RACER = '55555555-5555-4555-8555-555555555555';
const STACKER = '66666666-6666-4666-8666-666666666666';
const NOW = Math.floor(Date.now() / 1000);
const connect = async () => { const c = new Client({ connectionString: URL }); await c.connect(); return c; };
const session = {
  id: 'cs_race', object: 'checkout.session', mode: 'subscription', created: NOW, payment_status: 'paid',
  amount_total: 600, currency: 'usd', customer: 'cus_race', subscription: 'sub_race',
  client_reference_id: RACER, metadata: { tier: 'vendor-pro' }
};
const subscription = {
  id: 'sub_race', object: 'subscription', customer: 'cus_race', status: 'active', created: NOW,
  metadata: { user_id: RACER, tier: 'vendor-pro' },
  items: { data: [{ price: { id: 'price_pro', unit_amount: 600 } }] }
};
const event = (id, type, object) => ({ id, type, created: NOW, object: 'event', data: { object } });

(async () => {
  const a = await connect(), b = await connect();
  await a.query(`insert into auth.users (id, email) values ($1, 'race@once.test'), ($2, 'stack@interleaved.test')`,
    [RACER, STACKER]);

  const [checkoutOut, subscriptionOut] = await Promise.all([
    FULFILL.handleEvent(a, event('evt_race_checkout', 'checkout.session.completed', session), {}),
    FULFILL.handleEvent(b, event('evt_race_subscription', 'customer.subscription.created', subscription), {})
  ]);

  const rowsOf = async (uid, c) => (await (c || a).query(
    `select id, status from public.memberships where user_id = $1 and tier = 'vendor-pro' order by id`, [uid])).rows;
  const live = (await rowsOf(RACER)).filter(r => r.status !== 'expired');
  const events = (await a.query(
    `select status from public.stripe_events where event_id like 'evt_race_%' order by status`)).rows.map(r => r.status);

  /* the lost update both deliveries could have lost to before the index existed */
  await a.query('begin');
  await a.query(`insert into public.memberships (user_id, tier, status, starts_on)
                 values ($1, 'vendor-pro', 'active', current_date)`, [STACKER]);
  await b.query('begin');
  const loser = b.query(`insert into public.memberships (user_id, tier, status, starts_on)
                         values ($1, 'vendor-pro', 'active', current_date)`, [STACKER])
    .then(() => 'inserted', e => e.code);
  await a.query('commit');
  const interleaved = await loser;
  /* with no index the loser committed, which is the second live row; with it, there is nothing to keep */
  await b.query(interleaved === 'inserted' ? 'commit' : 'rollback');

  console.log(JSON.stringify({
    rows: live.length,
    events: events.join(','),
    applied: [checkoutOut.status, subscriptionOut.status].join(','),
    interleaved,
    interleaved_rows: (await rowsOf(STACKER)).filter(r => r.status !== 'expired').length
  }));
  await a.end(); await b.end();
})().catch(err => { console.error(err && err.stack || err); process.exitCode = 1; });
JS

echo "=== two deliveries at once"
REPO="$ROOT" SUPABASE_DB_URL="$URL" node /tmp/concurrent_delivery.cjs >/tmp/concurrency.json 2>/tmp/concurrency.err || \
  { echo "  concurrency harness failed:"; sed 's/^/  | /' /tmp/concurrency.err; }
check "both deliveries of one purchase are applied" "$(field /tmp/concurrency.json applied)" "processed,processed"
check "one purchase leaves one live row for the plan" "$(field /tmp/concurrency.json rows)" "1"
check "both deliveries are recorded as done" "$(field /tmp/concurrency.json events)" "done,done"
check "the losing insert of an interleaved pair is refused by the database" "$(field /tmp/concurrency.json interleaved)" "23505"
check "the member still has one live row after that refusal" "$(field /tmp/concurrency.json interleaved_rows)" "1"

# ---- retention: the delivery log cannot grow without bound -----------------------------------------------
echo "=== retention"
psql "$URL" -q -v ON_ERROR_STOP=1 <<'SQL'
insert into public.stripe_events (event_id, type, payload, status, received_at) values
  ('evt_old_done', 'checkout.session.completed', '{}'::jsonb, 'done', now() - interval '120 days'),
  ('evt_old_dead', 'checkout.session.completed', '{}'::jsonb, 'dead', now() - interval '120 days'),
  ('evt_edge_done', 'checkout.session.completed', '{}'::jsonb, 'done', now() - interval '89 days'),
  ('evt_new_done', 'checkout.session.completed', '{}'::jsonb, 'done', now());
SQL
env SUPABASE_DB_URL="$URL" STRIPE_SECRET_KEY=sk_test_local_stub \
    STRIPE_STUB_FILE=/tmp/stripe_fixture.json STRIPE_STUB_CALLS=/tmp/stripe_calls_3.json \
    node --require "$ROOT/qa/stripe_http_stub.cjs" "$ROOT/scripts/stripe_reconcile.js" >/tmp/reconcile_trim.log 2>&1
TRIM=$?
sed 's/^/  | /' /tmp/reconcile_trim.log
check "a pass that trims still exits 0" "$TRIM" "0"
check "deliveries past the retention window are deleted" \
  "$(q "select coalesce(string_agg(event_id, ','), '-') from public.stripe_events where event_id like 'evt_old_%'")" "-"
check "deliveries inside the window are kept, down to the 89th day" \
  "$(q "select count(*) from public.stripe_events where event_id in ('evt_new_done','evt_edge_done')")" "2"
check "the pass reports how many it trimmed" "$(field /tmp/reconcile_trim.log trimmed)" "2"

# ---- a dead delivery is alerted once, not every hour -----------------------------------------------
echo "=== dead delivery alert"
psql "$URL" -q -v ON_ERROR_STOP=1 -c "insert into public.stripe_events (event_id, type, payload, status, attempts, failure_kind, last_error, processed_at) values ('evt_alert_once', 'invoice.payment_failed', '{}'::jsonb, 'dead', 5, 'permanent', 'no member for this subscription', now())"
run_reconcile /tmp/reconcile_alert1.log /tmp/stripe_calls_alert1.json; ALERT1=$?
sed 's/^/  | /' /tmp/reconcile_alert1.log
check "a newly dead delivery alerts and makes the pass fail" "$ALERT1" "1"
check "the alert names the event and why it died" \
  "$(grep -c '::error title=Stripe delivery gave up::evt_alert_once permanent' /tmp/reconcile_alert1.log || true)" "1"
run_reconcile /tmp/reconcile_alert2.log /tmp/stripe_calls_alert2.json; ALERT2=$?
check "the same dead delivery is not alerted twice" \
  "$ALERT2/$(grep -c '::error' /tmp/reconcile_alert2.log || true)" "0/0"

# a delivery that spent a pass in `failed` (Stripe still retrying) must still alert when it gives up
psql "$URL" -q -v ON_ERROR_STOP=1 -c "insert into public.stripe_events (event_id, type, payload, status, attempts, failure_kind, last_error) values ('evt_alert_after_retries', 'invoice.payment_failed', '{}'::jsonb, 'failed', 2, 'transient', 'connection reset')"
run_reconcile /tmp/reconcile_alert3.log /tmp/stripe_calls_alert3.json; RETRYING=$?
check "a delivery that is still being retried does not alert" \
  "$RETRYING/$(grep -c '::error' /tmp/reconcile_alert3.log || true)" "0/0"
psql "$URL" -q -v ON_ERROR_STOP=1 -c "update public.stripe_events set status = 'dead' where event_id = 'evt_alert_after_retries'"
run_reconcile /tmp/reconcile_alert4.log /tmp/stripe_calls_alert4.json; DIED=$?
check "it alerts when it turns dead, even though an earlier pass saw it as failed" \
  "$DIED/$(grep -c '::error title=Stripe delivery gave up::evt_alert_after_retries' /tmp/reconcile_alert4.log || true)" "1/1"

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ] || exit 1
echo "REAL POSTGRES RECONCILIATION PROOF PASSED"