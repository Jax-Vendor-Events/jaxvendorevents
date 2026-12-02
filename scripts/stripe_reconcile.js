#!/usr/bin/env node
/* stripe_reconcile.js — one pass of the scheduled drift repair (see stripe-reconcile.js).
 *
 *   SUPABASE_DB_URL=postgres://… STRIPE_SECRET_KEY=rk_… node scripts/stripe_reconcile.js
 *   … --dry-run     report what would change, write nothing (not even the run record)
 *
 * STRIPE_RECONCILE_DAYS sets how far back the paid-checkout sweep looks (30 by default). The delivery
 * log is trimmed to its 90-day window by every pass (see stripe-reconcile.js).
 *
 * Prints one line per repair and one JSON summary line, then records the pass in automation_runs as
 * job `stripe_reconcile`. Exits 1 if a customer could not be read from Stripe, so a scheduled run is
 * red instead of quietly skipping them. Needs the `pg` package (the workflow installs it on the runner);
 * nothing is added to the repo's dependencies.
 *
 * A delivery that had to be given up (stripe_events.status = 'dead') is alerted once, not every hour:
 * the previous pass's automation_runs note lists the ids it already saw. The alert is a red GitHub
 * Actions annotation plus, when ALERT_WEBHOOK_URL is set, a POST of `{"text": "…"}` to it (a Slack
 * incoming webhook works as it is). Either way the run exits 1, so a scheduled pass cannot die quietly.
 *
 * GitHub Actions: .github/workflows/stripe-reconcile.yml (hourly at :37). Secrets: SUPABASE_DB_URL (the
 * Supabase Session pooler connection string), STRIPE_SECRET_KEY (read access to subscriptions is
 * enough), optionally STRIPE_TIER_PRICES (price id -> tier) and ALERT_WEBHOOK_URL (where dead-delivery
 * alerts are posted). */
'use strict';

const path = require('path');
const FULFILL = require(path.join(__dirname, '..', 'stripe-fulfill.js'));
const RECONCILE = require(path.join(__dirname, '..', 'stripe-reconcile.js'));

const DRY_RUN = process.argv.includes('--dry-run');
const SINCE_DAYS = Math.max(1, Number(process.env.STRIPE_RECONCILE_DAYS || 30) || 30);
const ALERT_URL = String(process.env.ALERT_WEBHOOK_URL || '').trim();

/* the ids the pass before already reported, so a dead delivery alerts once instead of every hour */
async function previouslySeen(db) {
  try {
    const r = await db.query(
      `select note from public.automation_runs where job = 'stripe_reconcile'
        order by ran_at desc limit 1`);
    const note = r.rows[0] && r.rows[0].note;
    const parsed = note ? JSON.parse(note) : null;
    return Array.isArray(parsed && parsed.dead_events) ? parsed.dead_events.map(String) : [];
  } catch (err) {
    /* failing open is noisy, but losing the alert for a real payment is worse */
    console.error('could not read the previous pass, so every dead delivery is reported again:',
      (err && err.message) || err);
    return [];
  }
}

function alertText(events) {
  const list = events.slice(0, 10).map(e =>
    e.event_id + ' (' + (e.failure_kind || 'unknown') + ')' + (e.last_error ? ': ' + e.last_error : '')).join('; ');
  return 'Jax Vendor Events: ' + events.length + ' Stripe delivery(ies) gave up and could not be applied — ' +
    list + (events.length > 10 ? '; …' : '') + '. A reconciliation pass may already have repaired them; check the run log.';
}

async function alert(text) {
  if (!ALERT_URL) return false;
  const res = await fetch(ALERT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error('alert webhook answered ' + res.status);
  return true;
}

/* a GitHub Actions annotation: the run shows an error instead of a wall of log lines */
const annotation = s => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

function env(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) {
    console.error('missing ' + name + '; nothing to do');
    process.exit(1);
  }
  return value;
}

(async () => {
  let Client;
  try {
    Client = require('pg').Client;
  } catch (_) {
    console.error('this script needs the pg package (npm install --no-save pg)');
    process.exit(1);
  }

  const db = new Client({ connectionString: env('SUPABASE_DB_URL') });
  await db.connect();
  try {
    const report = await RECONCILE.reconcile(db, {
      stripe: RECONCILE.stripeClient({ secretKey: env('STRIPE_SECRET_KEY') }),
      priceTiers: FULFILL.priceTiers(process.env),
      sinceDays: SINCE_DAYS,
      dryRun: DRY_RUN
    });

    for (const change of report.changes) console.log('changed', change.action, JSON.stringify(change));
    for (const skipped of report.skipped) console.log('skipped', skipped.reason, JSON.stringify(skipped));
    for (const failure of report.failures) {
      console.log('failure', failure.scope || failure.customer_id, failure.error);
    }
    for (const dead of report.dead_events) {
      console.log('unapplied event', dead.event_id, dead.failure_kind || '', dead.last_error || '');
    }
    console.log(JSON.stringify({
      job: report.job, dry_run: report.dry_run, ok: report.ok,
      customers: report.customers, checkouts: report.checkouts_seen,
      subscriptions: report.subscriptions_seen,
      changed: report.changed, trimmed: report.trimmed, skipped: report.skipped.length,
      failures: report.failures.length, dead_events: report.dead_events.length
    }));

    /* Only deliveries Stripe had to give up on: a `failed` row is still retried by Stripe. */
    let newDead = [];
    if (!DRY_RUN) {
      newDead = RECONCILE.unreportedDeadEvents(
        report.dead_events.filter(e => e.status === 'dead'), await previouslySeen(db));
      if (newDead.length) {
        const text = alertText(newDead);
        for (const event of newDead) {
          console.log('::error title=Stripe delivery gave up::' + annotation(
            event.event_id + ' ' + (event.failure_kind || '') + ' ' + (event.last_error || '').slice(0, 220)));
        }
        try {
          console.log((await alert(text))
            ? 'alerted ' + newDead.length + ' dead delivery(ies)'
            : 'dead delivery alert: ' + text);
        } catch (err) {
          console.error('alert failed:', (err && err.message) || err);
        }
      }
    }

    if (!DRY_RUN) {
      await db.query(
        `insert into public.automation_runs (job, changed, note) values ('stripe_reconcile', $1, $2)`,
        [report.changed, JSON.stringify({
          customers: report.customers,
          checkouts: report.checkouts_seen,
          subscriptions: report.subscriptions_seen,
          trimmed: report.trimmed,
          changes: report.changes,
          skipped: report.skipped,
          failures: report.failures,
          /* only the dead ones are the alert's memory; a `failed` delivery is still Stripe's to retry */
          dead_events: report.dead_events.filter(e => e.status === 'dead').map(e => e.event_id),
          failed_events: report.dead_events.filter(e => e.status !== 'dead').map(e => e.event_id)
        })]);
    }
    process.exitCode = report.failures.length || newDead.length ? 1 : 0;
  } finally {
    await db.end();
  }
})().catch(err => {
  console.error('reconcile failed:', (err && err.message) || err);
  process.exitCode = 1;
});
