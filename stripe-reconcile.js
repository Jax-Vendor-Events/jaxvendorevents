/* Jax Vendor Events · scheduled Stripe reconciliation (Nov 25 2026).
   The webhook is the fast path; this is the safety net under it. Once an hour it asks Stripe what is
   actually paid for and compares that with the rows the deliveries were supposed to write:

     a paid checkout session no delivery ever applied       -> the membership and/or placement it bought
     a live subscription (active / trialing) with no plan   -> membership (and its plan window)
     a plan still active for a subscription Stripe says ended-> demote that plan only
     a past_due subscription inside its grace window         -> left alone; the row's own "until" is the deadline
     a grace window that has run out                         -> demote that plan

   The first line is what a missed delivery on a *first* purchase needs: it left no stripe_events row
   and no stripe_customers row, so there is nothing on our side to start from. Stripe keeps checkout
   sessions (its events only live 30 days), so listing the paid ones in a window and applying any that
   no `done` delivery accounts for finds the purchase anyway.

   It only repairs what it can prove: an unrecognised plan, a customer with no member, and a membership
   whose subscription Stripe does not return are reported, not changed; a manual membership (no
   subscription id) is never touched. Every change is returned in the report, which
   scripts/stripe_reconcile.js prints and records in automation_runs.

   It also trims the delivery log. stripe_events is a duplicate guard and a short audit trail, not an
   archive, so every pass deletes the rows no reader can still need (older than 90 days) instead of
   letting the table grow forever.

   Nothing here is browser code. The only I/O is the injected Stripe client's listSubscriptions /
   listCheckouts and the database client's query(). stripeClient() at the bottom is the real HTTP one. */
'use strict';

const FULFILL = require('./stripe-fulfill.js');

/* what Stripe means by "this is paid for right now": the states the webhook activates a subscription on,
   and the payment states a completed checkout can carry (a trial checkout needs no payment). past_due /
   unpaid are deliberately absent — a past_due plan lives only through its grace window (the row's own
   "until"), and the webhook demotes the others, so a reconciliation must not re-activate a plan that has
   stopped paying. */
const ENTITLED = new Set(['active', 'trialing']);
const PAID = new Set(['paid', 'no_payment_required']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/* how far back to look for checkouts; the workflow runs hourly, so this is only about old gaps */
const DEFAULT_DAYS = 30;
/* how long a delivery is remembered. Stripe stops redelivering an event after about three days, the
   checkout sweep reads the last 30, and a dead event's row is a report rather than a guard by then, so
   90 days leaves every reader of this table far more than it needs. */
const RETENTION_DAYS = 90;

const today = () => new Date().toISOString().slice(0, 10);
const lower = v => String(v || '').toLowerCase();

function rows(db, text, params) {
  return db.query(text, params || []).then(r => r.rows || []);
}

function change(report, action, detail) {
  report.changes.push(Object.assign({ action }, detail));
}

function skip(report, reason, detail) {
  report.skipped.push(Object.assign({ reason }, detail));
}

/* Delete deliveries no reader can still want: past Stripe's retry window, outside the checkout sweep,
   and long since reported. A dry run counts them instead of writing, the same way the rest of the pass
   does. Returns how many rows were (or would be) removed. */
async function trimEvents(db, opts) {
  const old = 'from public.stripe_events where received_at < now() - make_interval(days => $1::int)';
  const counted = await rows(db, (opts && opts.dryRun)
    ? `select count(*)::int as n ${old}`
    : `with gone as (delete ${old} returning 1) select count(*)::int as n from gone`, [RETENTION_DAYS]);
  return Number(counted[0].n);
}

/* the member a Stripe object names, when the Payment Link or the dashboard set it */
function memberOf(object) {
  const md = (object && object.metadata) || {};
  const id = String((object && object.client_reference_id) || md.user_id || '');
  return UUID.test(id) ? id : null;
}

/* the member a subscription list names, for a customer whose mapping is missing */
function memberFrom(subs) {
  for (const sub of subs) {
    const id = memberOf(sub);
    if (id) return id;
  }
  return null;
}

/* ---------- checkouts no delivery ever applied ---------- */

async function repairCheckouts(db, o, report) {
  const days = Math.max(1, Number(o.sinceDays) || DEFAULT_DAYS);
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  let sessions;
  try {
    sessions = await o.stripe.listCheckouts({ since });
    if (!Array.isArray(sessions)) throw new Error('the Stripe client did not return a list');
  } catch (err) {
    report.failures.push({
      scope: 'checkout discovery', customer_id: null,
      error: String((err && err.message) || err).slice(0, 300)
    });
    return;
  }
  const paid = sessions.filter(s => s && s.id && PAID.has(lower(s.payment_status)));
  report.checkouts_seen = paid.length;
  if (!paid.length) return;

  /* A delivery that landed — or an earlier pass that repaired this session — recorded the session in
     stripe_events. That row is the whole reason not to re-apply it every hour, and it is why a repaired
     checkout is recorded below with the same shape. */
  const floor = new Date((since - 300) * 1000).toISOString();
  const accounted = new Set((await rows(db,
    `select payload->>'id' as id from public.stripe_events
      where status = 'done' and received_at >= $2::timestamptz
        and payload->>'id' = any($1::text[])`,
    [paid.map(s => String(s.id)), floor])).map(r => r.id));

  for (const session of paid) {
    const sessionId = String(session.id);
    if (accounted.has(sessionId)) continue;
    const detail = { session_id: sessionId, customer_id: session.customer ? String(session.customer) : null };
    const userId = memberOf(session);
    const tier = FULFILL.tierOf(session, o);
    if (!userId) {
      skip(report, 'paid checkout is not tied to a member, so it cannot be applied or refunded here',
        Object.assign(detail, { amount_total: session.amount_total }));
      continue;
    }
    if (!tier) {
      skip(report, 'paid checkout has no recognised plan (set metadata.tier on the Payment Link)',
        Object.assign(detail, { user_id: userId }));
      continue;
    }
    if (o.dryRun) {
      change(report, 'recover-checkout', Object.assign(detail, { user_id: userId, tier }));
      continue;
    }
    let out;
    try {
      out = await FULFILL.applyCheckout(db, session, o);
    } catch (err) {
      report.failures.push({
        scope: 'checkout repair', customer_id: detail.customer_id, user_id: userId, session_id: sessionId,
        error: String((err && err.message) || err).slice(0, 300)
      });
      continue;
    }
    if (out.status !== 'processed') {
      skip(report, 'checkout was not applied (' + out.reason + ')', Object.assign(detail, { user_id: userId }));
      continue;
    }
    await rows(db,
      `insert into public.stripe_events (event_id, type, payload, status, attempts, event_created, processed_at)
       values ($1, 'checkout.session.completed', $2::jsonb, 'done', 1, $3, now())
       on conflict (event_id) do nothing`,
      ['reconcile:checkout:' + sessionId, JSON.stringify(session),
        Number.isFinite(Number(session.created)) ? Number(session.created) : null]);
    change(report, 'recover-checkout', Object.assign(detail, {
      user_id: userId, tier,
      membership: out.membership || null,
      placement: out.placement ? out.placement.until : null
    }));
  }
}

/* ---------- memberships and plan windows, per member ---------- */

async function reconcileUser(db, bucket, o, report) {
  const userId = bucket.user_id;
  const who = { user_id: userId, customer_ids: bucket.customer_ids };
  const subsById = new Map();
  bucket.subs.forEach(s => { if (s && s.id) subsById.set(String(s.id), s); });

  /* one entitled subscription per plan: the newest, so an upgrade does not lose to the plan it replaced */
  const entitled = new Map();
  for (const sub of bucket.subs) {
    if (!sub || !sub.id) continue;
    if (!ENTITLED.has(lower(sub.status))) continue;
    const tier = FULFILL.tierOf(sub, o);
    if (!tier || FULFILL.SUBSCRIPTION_TIERS.indexOf(tier) < 0) {
      skip(report, 'a live subscription has no recognised plan',
        Object.assign({}, who, { subscription_id: String(sub.id), status: lower(sub.status) }));
      continue;
    }
    const seen = entitled.get(tier);
    if (!seen || Number(sub.created || 0) > Number(seen.created || 0)) entitled.set(tier, sub);
  }

  /* read the member's rows now, not at the start of the pass: an earlier customer for the same member may
     already have written them */
  const mine = await rows(db,
    `select id, tier, status, "until", past_due_since, stripe_subscription_id
       from public.memberships where user_id = $1 order by id`, [userId]);
  const liveRow = m => lower(m.status) === 'active' && (!m.until || FULFILL.isoDay(m.until) >= today());
  const plans = mine.filter(m => FULFILL.SUBSCRIPTION_TIERS.indexOf(m.tier) >= 0);

  /* a manual grant (no subscription id) is only looked at when a paid subscription shares its plan, and
     then only to adopt that subscription onto the row */
  const tiers = new Set(entitled.keys());
  plans.forEach(m => { if (m.stripe_subscription_id) tiers.add(m.tier); });

  for (const tier of tiers) {
    const mineTier = plans.filter(m => m.tier === tier);
    const live = entitled.get(tier);

    if (live) {
      /* already healthy: an active row tied to a subscription Stripe still calls active */
      const healthy = mineTier.find(m => liveRow(m) && !m.past_due_since && m.stripe_subscription_id &&
        subsById.has(String(m.stripe_subscription_id)) &&
        ENTITLED.has(lower(subsById.get(String(m.stripe_subscription_id)).status)));
      const subId = healthy ? String(healthy.stripe_subscription_id) : String(live.id);
      const detail = { tier, subscription_id: subId };
      if (!healthy) {
        if (o.dryRun) {
          change(report, 'activate-membership', Object.assign({}, who, detail));
        } else {
          const out = await FULFILL.activateMembership(db, userId, tier, subId);
          change(report, 'activate-membership', Object.assign({}, who, detail, { membership: out.membership }));
        }
      }
      const window = await FULFILL.ensurePlacement(db, userId, tier, subId, { dryRun: !!o.dryRun });
      if (window && window.window !== 'live') {
        change(report, 'placement-' + window.window,
          Object.assign({}, who, detail, { until: window.until }));
      }
      continue;
    }

    /* no paid subscription for this plan: an active row still claiming one is drift — unless the
       subscription is past due and still inside its grace window, which is a plan that keeps working
       while Stripe retries the card. */
    for (const m of mineTier) {
      if (!m.stripe_subscription_id) continue;
      const sub = subsById.get(String(m.stripe_subscription_id));
      if (!sub) {
        if (!liveRow(m)) continue;
        skip(report, 'subscription is not in Stripe for this customer, so the row is reported rather than demoted',
          Object.assign({}, who, { tier, subscription_id: String(m.stripe_subscription_id) }));
        continue;
      }
      const status = lower(sub.status) || 'unknown';
      const detail = { tier, subscription_id: String(m.stripe_subscription_id), status };
      if (status === 'past_due' && lower(m.status) === 'active' && liveRow(m)) {
        /* the row's own "until" is the deadline. A row without the marker never received its failure
           (a missed delivery), so the window starts here instead of trusting a deadline never written. */
        if (!m.past_due_since) {
          if (o.dryRun) {
            change(report, 'grace-started', Object.assign({}, who, detail,
              { grace_days: FULFILL.PAYMENT_GRACE_DAYS }));
          } else {
            const out = await FULFILL.startGrace(db, userId, String(m.stripe_subscription_id), tier);
            change(report, 'grace-started', Object.assign({}, who, detail, { until: out.grace_until }));
          }
        }
        continue;
      }
      if (!liveRow(m) && status !== 'past_due') continue;   /* already closed, nothing to repair */
      if (o.dryRun) {
        change(report, 'demote-membership', Object.assign({}, who, detail));
        continue;
      }
      const out = await FULFILL.demote(db, userId,
        status === 'past_due'
          ? 'reconciled: subscription ' + m.stripe_subscription_id + ' was past due past its ' +
            FULFILL.PAYMENT_GRACE_DAYS + '-day grace window'
          : 'reconciled: subscription ' + m.stripe_subscription_id + ' is ' + status,
        { subscription_id: String(m.stripe_subscription_id), memberships: [m], tiers: [tier] });
      if (out.demoted || out.placements_cleared) {
        change(report, 'demote-membership', Object.assign({}, who, detail, {
          demoted: out.demoted, placements_cleared: out.placements_cleared
        }));
      }
    }
  }
}

/* A dead delivery is worth waking someone for, but once: every pass keeps listing it until the 90-day
   trim, so an alert is only for the ids the pass before had not reported yet (that note is stored in
   automation_runs by scripts/stripe_reconcile.js). */
function unreportedDeadEvents(deadEvents, reported) {
  const seen = reported instanceof Set ? reported : new Set(reported || []);
  return (deadEvents || []).filter(e => e && e.event_id && !seen.has(String(e.event_id)));
}

/**
 * Compare what Stripe says is paid for with the memberships and plan windows, and repair the drift.
 * @param {{query:Function}} db
 * @param {{stripe:{listSubscriptions:Function, listCheckouts:Function}, priceTiers?:object,
 *          sinceDays?:number, dryRun?:boolean, asRoot?:Function}} opts
 * @returns {Promise<object>} the report: counts, every change, what was skipped, failures, dead events
 */
async function reconcile(db, opts) {
  const o = opts || {};
  if (!o.stripe || typeof o.stripe.listSubscriptions !== 'function' ||
      typeof o.stripe.listCheckouts !== 'function') {
    throw new Error('reconcile needs a Stripe client with listSubscriptions and listCheckouts');
  }
  if (o.asRoot) await o.asRoot();

  const report = {
    job: 'stripe_reconcile', dry_run: !!o.dryRun, ok: true,
    customers: 0, checkouts_seen: 0, subscriptions_seen: 0, changed: 0, trimmed: 0,
    changes: [], skipped: [], failures: [], dead_events: []
  };

  /* maintenance before the pass reads the log: an event older than the window is no longer a starting
     point for a repair, and this run's report should describe the rows that remain. A trim that fails
     is reported like any other failure instead of hiding the repairs after it. */
  try {
    report.trimmed = await trimEvents(db, { dryRun: !!o.dryRun });
  } catch (err) {
    report.failures.push({
      scope: 'stripe_events retention', customer_id: null,
      error: String((err && err.message) || err).slice(0, 300)
    });
  }

  await repairCheckouts(db, o, report);

  /* read the mappings after the checkout pass: repairing a first purchase writes one, and that customer
     should be verified by the same run */
  const mappings = await rows(db, `select customer_id, user_id from public.stripe_customers order by customer_id`);
  /* a delivery that gave up is exactly the case a person would otherwise have to notice, so the events
     themselves are a starting point too (and part of the report either way) */
  const pending = await rows(db,
    `select event_id, status, payload, failure_kind, attempts, last_error
       from public.stripe_events where status in ('dead', 'failed') order by received_at desc limit 50`);
  report.dead_events = pending.map(e => ({
    event_id: e.event_id, status: e.status, failure_kind: e.failure_kind,
    attempts: Number(e.attempts) || null, last_error: e.last_error
  }));

  const customers = new Map();
  mappings.forEach(m => customers.set(String(m.customer_id), {
    user_id: m.user_id, mapped: true, source: 'stripe_customers'
  }));
  pending.forEach(e => {
    const object = (e.payload && typeof e.payload === 'object') ? e.payload : {};
    const customer = object.customer ? String(object.customer) : null;
    if (!customer || customers.has(customer)) return;
    customers.set(customer, { user_id: memberOf(object), mapped: false, source: 'dead event ' + e.event_id });
  });

  const byUser = new Map();
  for (const [customerId, target] of customers) {
    report.customers++;
    let subs;
    try {
      subs = await o.stripe.listSubscriptions(customerId);
      if (!Array.isArray(subs)) throw new Error('the Stripe client did not return a list');
    } catch (err) {
      report.failures.push({ customer_id: customerId, error: String((err && err.message) || err).slice(0, 300) });
      continue;
    }
    report.subscriptions_seen += subs.length;

    const userId = target.user_id || memberFrom(subs);
    if (!userId) {
      report.skipped.push({
        reason: 'customer is not linked to a member', customer_id: customerId, source: target.source,
        subscription_ids: subs.map(s => String((s && s.id) || '')).filter(Boolean).slice(0, 10)
      });
      continue;
    }
    if (!target.mapped) {
      /* the dead delivery named the member; writing the mapping is part of the repair, so the next pass
         finds the customer without it. do nothing on a conflict so a stale payload can never reassign a
         customer that is already mapped. */
      if (!o.dryRun) {
        await rows(db, `insert into public.stripe_customers (customer_id, user_id) values ($1, $2)
                        on conflict (customer_id) do nothing`, [customerId, userId]);
      }
      change(report, 'map-customer', { customer_id: customerId, user_id: userId, source: target.source });
    }

    const bucket = byUser.get(userId) || { user_id: userId, customer_ids: [], subs: [] };
    bucket.customer_ids.push(customerId);
    bucket.subs.push(...subs);
    byUser.set(userId, bucket);
  }

  for (const bucket of byUser.values()) await reconcileUser(db, bucket, o, report);

  report.changed = report.changes.length;
  report.ok = report.failures.length === 0;
  return report;
}

/* ---------- the real Stripe client ---------- */

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) return AbortSignal.timeout(ms);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (timer.unref) timer.unref();
  return controller.signal;
}

/* The only two calls reconciliation needs, over fetch. status=all is what lets a missed cancellation be
   told from a subscription this account has never heard of. */
function stripeClient(opts) {
  const key = (opts && opts.secretKey) || '';
  const fetchImpl = (opts && opts.fetchImpl) || globalThis.fetch;
  if (!key) throw new Error('STRIPE_SECRET_KEY is required');
  if (typeof fetchImpl !== 'function') throw new Error('this Node runtime has no fetch');

  async function list(path, params) {
    const out = [];
    let after = null;
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams(Object.assign({ limit: '100' }, params));
      if (after) query.set('starting_after', after);
      const res = await fetchImpl('https://api.stripe.com' + path + '?' + query, {
        headers: { authorization: 'Bearer ' + key },
        signal: timeoutSignal(20000)
      });
      let body = null;
      try { body = await res.json(); } catch (_) { body = null; }
      if (!res.ok) {
        throw new Error('stripe ' + res.status + ': ' +
          ((body && body.error && body.error.message) || res.statusText || path + ' failed'));
      }
      const data = (body && body.data) || [];
      out.push(...data);
      if (!body || !body.has_more || !data.length) break;
      after = data[data.length - 1].id;
    }
    return out;
  }

  return {
    listSubscriptions: customerId => list('/v1/subscriptions', { customer: customerId, status: 'all' }),
    listCheckouts: o => list('/v1/checkout/sessions',
      Object.assign({ status: 'complete' }, o && o.since ? { 'created[gte]': String(o.since) } : {}))
  };
}

module.exports = { ENTITLED, PAID, reconcile, stripeClient, unreportedDeadEvents };
