/* Jax Vendor Events · Stripe fulfillment (Nov 25 2026).
   Turns a signed Stripe webhook into the rows the plan gates already read, so paying switches a plan on
   with nobody in the loop:
     checkout completed          -> memberships (active) and/or a paid-placement window
     subscription created/updated-> active plans stay active; past_due keeps that plan through its grace
                                  window while Stripe retries the card; any other ended state (unpaid,
                                  canceled, paused, incomplete…) demotes that plan only
     subscription deleted        -> demote that plan, clear the placements that plan owns
     invoice payment failed      -> the same grace window for the plan the invoice is for
     invoice paid                -> clear that plan's grace at once, so a card that went through never
                                    leaves the member looking past due until the next repair pass
   A member can hold more than one plan (Vendor Pro and Organizer Plus, say), so every demotion is
   scoped to the subscription the event names: the other plan, its gated access and anything bought
   separately (a featured-event spot, a newsletter sponsorship) are left untouched. When the event
   carries only a customer id the plan is resolved from the subscription, then the price/amount, and
   then the member's single active plan; a genuinely ambiguous event changes nothing and says so.
   The database enforces the same reading (jve_has_tier checks status/until), so a demotion really closes
   the desk, the unlimited itinerary and the share link on the next page load. The grace window rides on
   that same "until" date, so access also stops on time when nothing else runs.

   Nothing here is browser code and nothing is imported by the site's pages. qa/live_server.cjs mounts
   it at POST /stripe/webhook; any other Node host can do the same. Secrets come from the environment
   only: STRIPE_WEBHOOK_SECRET (signature) and optionally STRIPE_TIER_PRICES (JSON map of price id ->
   tier, for Payment Links whose price should decide the plan without metadata).

   Retries: Stripe delivers at least once and retries for days, so every write here is idempotent — a
   membership is updated-or-inserted, and a placement is keyed by its Stripe checkout session, so the
   same purchase can be applied repeatedly without buying the window twice. The paid document is written
   with a version check, so two checkouts landing at the same moment both keep their window.
   stripe_events records the event id with a status (processing / done / failed / stale / dead): an id
   that reached done or stale is a no-op, an id left failed or processing is a crash or a timeout and is
   allowed to run again, and an id marked dead will not be retried (a deterministic error such as a
   payment for a member that does not exist, or a transient one that outlived MAX_ATTEMPTS).
   stripe_subjects keeps the newest event.created per subscription, so an event that arrives late and
   out of order is recorded as stale instead of reviving a plan that was cancelled after it.

   A scheduled reconciliation (stripe-reconcile.js) repairs what a missed or dead delivery left behind by
   comparing these rows with Stripe's own subscriptions and paid checkouts. It reuses applyCheckout/
   demote/activateMembership/ensurePlacement below, so a repair and a webhook apply exactly the same rules. */
'use strict';

const crypto = require('crypto');

const SUBSCRIPTION_TIERS = ['vendor-pro', 'organizer-plus', 'directory-sponsor'];
/* A declined renewal is not a cancellation. Stripe keeps retrying the charge for days and most of them
   recover, so past_due opens a grace window instead of closing the plan: the row stays active and its
   own "until" becomes the deadline (today + this many days, counted from the first failure), which is
   the date jve_has_tier() already reads. Access therefore stops on time even if no pass ever runs. */
const PAYMENT_GRACE_DAYS = 7;
/* the states that mean "no longer paid for": the plan closes at once. past_due is deliberately absent —
   it is the retry window above. It is the complement of what stripe-reconcile.js entitles, so the
   webhook and the hourly repair agree on whether a paused or incomplete plan is open. */
const ENDED_STATES = new Set(['unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused']);
const PLACEMENTS = {
  'featured-event': { key: 'featured_events', days: 7 },
  'deadline-spotlight': { key: 'deadline_spotlights', days: 30 },
  'newsletter-sponsor': { key: 'newsletter_sponsors', days: 14 },
  'directory-sponsor': { key: 'directory_sponsor', days: 30 },
  'featured-vendor': { key: 'featured_vendors', days: 7 },
  'vendor-pro': { key: 'vendor_pro', days: 30 }
};
const KNOWN_TIERS = new Set(SUBSCRIPTION_TIERS.concat(Object.keys(PLACEMENTS)));

/* the two software plans have one unambiguous monthly price each, so a Payment Link works without any
   metadata at all. One-off placements can be ambiguous at the same amount, so those take metadata.tier
   (or STRIPE_TIER_PRICES) instead of guessing. */
const AMOUNT_TIERS = { 600: 'vendor-pro', 2900: 'organizer-plus' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseSignature(header) {
  if (!header || typeof header !== 'string') return null;
  const out = { t: null, v1: [] };
  header.split(',').forEach(part => {
    const i = part.indexOf('=');
    if (i < 1) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') out.t = v;
    else if (k === 'v1') out.v1.push(v);
  });
  if (!out.t || !out.v1.length) return null;
  return out;
}

/* Stripe's scheme: v1 = HMAC-SHA256(secret, `${t}.${raw body}`), constant-time compare, 5 min tolerance. */
function verifySignature(rawBody, header, secret, toleranceSec) {
  const p = parseSignature(header);
  if (!secret) return { ok: false, reason: 'no secret configured' };
  if (!p) return { ok: false, reason: 'malformed signature header' };
  const ts = Number(p.t);
  const tol = toleranceSec == null ? 300 : toleranceSec;
  if (!isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > tol) return { ok: false, reason: 'timestamp outside tolerance' };
  const expected = crypto.createHmac('sha256', secret).update(p.t + '.').update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  for (const sig of p.v1) {
    const b = Buffer.from(String(sig), 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return { ok: true };
  }
  return { ok: false, reason: 'signature mismatch' };
}

function priceTiers(env) {
  const raw = (env || process.env).STRIPE_TIER_PRICES;
  if (!raw) return {};
  try {
    const m = JSON.parse(raw);
    const out = {};
    Object.keys(m || {}).forEach(k => { if (KNOWN_TIERS.has(m[k])) out[k] = m[k]; });
    return out;
  } catch (_) { return {}; }
}

/* which plan/placement a Stripe object bought: metadata.tier, then a mapped price id, then (for a
   subscription only) the plan's monthly amount. */
function tierOf(object, opts) {
  const o = object || {};
  const md = Object.assign({}, o.metadata || {});
  if (md.tier && KNOWN_TIERS.has(md.tier)) return md.tier;
  const prices = (opts && opts.priceTiers) || priceTiers();
  const lines = (o.lines && o.lines.data) || [];
  const items = (o.items && o.items.data) || [];
  const ids = [];
  if (o.price && o.price.id) ids.push(o.price.id);
  if (o.plan && o.plan.id) ids.push(o.plan.id);
  lines.forEach(l => { if (l && l.price && l.price.id) ids.push(l.price.id); });
  items.forEach(i => { if (i && i.price && i.price.id) ids.push(i.price.id); });
  for (const id of ids) if (prices[id]) return prices[id];
  /* the plan can also be recognised from what it costs: a checkout's amount_total, a subscription
     item's unit_amount, or an invoice's amount_due (which is what a customer-only invoice has left).
     Only the two software plans are mapped, because one-off placements overlap at the same prices. */
  const amounts = [];
  if (o.mode === 'subscription' && Number.isFinite(o.amount_total)) amounts.push(o.amount_total);
  items.forEach(i => { if (i && i.price && Number.isFinite(i.price.unit_amount)) amounts.push(i.price.unit_amount); });
  [o.amount_due, o.amount_paid, o.total, o.subtotal].forEach(v => { if (Number.isFinite(v) && v > 0) amounts.push(v); });
  lines.forEach(l => { if (l && Number.isFinite(l.amount)) amounts.push(l.amount); });
  for (const a of amounts) if (AMOUNT_TIERS[a]) return AMOUNT_TIERS[a];
  return null;
}

/* The subscription an event is about. Stripe puts it in different places depending on the object: a
   subscription object *is* the id, an invoice carries `subscription` (and, in newer API versions, a
   line or parent reference), a checkout session carries `subscription`. Reading all of them is what
   lets a cancellation land on the right plan instead of the member's first one. */
function subscriptionIdOf(event, object) {
  const o = object || {};
  const type = String((event && event.type) || '');
  const found = [];
  if (o.subscription) found.push(o.subscription);
  if (type.indexOf('customer.subscription.') === 0 && o.id) found.push(o.id);
  if (o.parent && o.parent.subscription_details) found.push(o.parent.subscription_details.subscription);
  if (o.metadata && o.metadata.subscription_id) found.push(o.metadata.subscription_id);
  ((o.lines && o.lines.data) || []).forEach(l => {
    if (!l) return;
    if (l.subscription) found.push(l.subscription);
    if (l.parent && l.parent.subscription_item_details) found.push(l.parent.subscription_item_details.subscription);
  });
  const id = found.find(v => typeof v === 'string' && v);
  return id || null;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}
function plusDays(n) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/* a date column arrives as a JS Date from pg and as text from some drivers; both mean the same day */
function isoDay(v) {
  if (!v) return null;
  if (v instanceof Date) return new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

function rows(db, text, params) {
  return db.query(text, params || []).then(r => r.rows || []);
}

/* ---------- memberships ---------- */

async function activateMembership(db, userId, tier, subscriptionId) {
  /* Exactly one live row per member and plan, even when two deliveries for the same purchase arrive
     together. The update names a single row — the live one, else the newest history row — so a table
     holding more than one expired row for the plan can never be flipped into two active ones. The
     insert relies on the memberships_live_uniq index (20261126_stripe_billing.sql): for the loser of
     a race it changes nothing, and the same activation is then applied to the row the winner wrote
     instead of stacking a second one. */
  const activateOne = () => rows(db,
    `update public.memberships
        set status = 'active',
            starts_on = coalesce(starts_on, current_date),
            "until" = null,
            past_due_since = null,
            stripe_subscription_id = coalesce($3, stripe_subscription_id)
      where id = (select id from public.memberships
                   where user_id = $1 and tier = $2
                   order by (status <> 'expired') desc, id desc limit 1)
      returning id`, [userId, tier, subscriptionId || null]);

  const updated = await activateOne();
  if (updated.length) return { membership: 'updated', id: updated[0].id };
  const inserted = await rows(db,
    `insert into public.memberships (user_id, tier, status, starts_on, "until", stripe_subscription_id)
     values ($1, $2, 'active', current_date, null, $3)
     on conflict (user_id, tier) where status <> 'expired' do nothing
     returning id`, [userId, tier, subscriptionId || null]);
  if (inserted.length) return { membership: 'created', id: inserted[0].id };
  const raced = await activateOne();
  return { membership: 'updated', id: raced[0] && raced[0].id };
}

async function userIdFor(db, subscriptionId, customerId) {
  if (subscriptionId) {
    const bySub = await rows(db,
      `select user_id from public.memberships where stripe_subscription_id = $1 limit 1`, [subscriptionId]);
    if (bySub.length) return bySub[0].user_id;
  }
  if (customerId) {
    const byCustomer = await rows(db,
      `select user_id from public.stripe_customers where customer_id = $1 limit 1`, [customerId]);
    if (byCustomer.length) return byCustomer[0].user_id;
  }
  return null;
}

/* Which rows a failure or cancellation is about — never "everything this member has", and never a plan
   nobody pays for: only a row carrying a Stripe subscription id can be a target, so a manual grant (a
   comp) is never put on a deadline by a failed charge for something else. Resolution order: the
   subscription the event names, then the plan its price/amount names, then the member's one active
   plan. A member with several plans and an event that names none is reported as ambiguous and nothing
   is touched, because guessing would close a plan that is paid for. */
async function demotionTarget(db, userId, subscriptionId, tier) {
  const isPlan = t => SUBSCRIPTION_TIERS.indexOf(t) >= 0;
  if (subscriptionId) {
    const all = await rows(db,
      `select id, tier, status from public.memberships
        where user_id = $1 and stripe_subscription_id = $2 order by id`, [userId, subscriptionId]);
    if (all.length) {
      return {
        subscription_id: subscriptionId,
        memberships: all.filter(r => r.status !== 'expired'),
        tiers: all.map(r => r.tier).filter((t, i, a) => a.indexOf(t) === i)
      };
    }
  }
  if (tier && isPlan(tier)) {
    const byTier = await rows(db,
      `select id, tier, status, stripe_subscription_id from public.memberships
        where user_id = $1 and tier = $2 and status <> 'expired'
          and stripe_subscription_id is not null order by id`, [userId, tier]);
    if (byTier.length) {
      /* every row here carries a subscription, and memberships_live_uniq keeps it to one row */
      return { subscription_id: subscriptionId || byTier[0].stripe_subscription_id, memberships: byTier, tiers: [tier] };
    }
  }
  const active = await rows(db,
    `select id, tier, status, stripe_subscription_id from public.memberships
      where user_id = $1 and status = 'active' and stripe_subscription_id is not null order by id`,
    [userId]);
  if (active.length === 1) {
    return {
      subscription_id: subscriptionId || active[0].stripe_subscription_id,
      memberships: active, tiers: [active[0].tier]
    };
  }
  if (active.length === 0) return { subscription_id: subscriptionId || null, memberships: [], tiers: [] };
  return {
    ambiguous: true,
    reason: 'customer holds several plans and the event names none (' + active.map(r => r.tier).join(', ') + ')'
  };
}

/* demote: only the rows in scope stop being active, which is what jve_has_tier reads. The rows stay for
   history; "until" is yesterday so an accidental later promotion cannot revive them. Placements clear
   only when they belong to the demoted plan — anything bought separately keeps its window. */
async function demote(db, userId, reason, scope) {
  if (!userId) return { demoted: 0 };
  const s = scope || {};
  const ids = (s.memberships || []).map(m => Number(m.id)).filter(n => isFinite(n));
  let out = [];
  if (ids.length) {
    out = await rows(db,
      `update public.memberships
          set status = 'expired', "until" = current_date - 1, past_due_since = null
        where id = any($1::bigint[]) and status <> 'expired'
        returning tier`, [ids]);
  }
  const cleared = await clearPlacements(db, userId,
    { tiers: s.tiers || [], subscriptionId: s.subscription_id || null });
  return {
    demoted: out.length,
    tiers: out.map(r => r.tier),
    reason: reason || 'subscription ended',
    subscription_id: s.subscription_id || null,
    placements_cleared: cleared
  };
}

/* Resolve what a failure/cancellation is about, then demote only that. Both the subscription and the
   invoice path return the shape the route logs: 'processed' with what changed, or 'ignored' with why
   nothing did (several plans and an event that names none). */
async function demoteFor(db, userId, subscriptionId, tier, reason) {
  const target = await demotionTarget(db, userId, subscriptionId, tier);
  if (target.ambiguous) {
    return { status: 'ignored', reason: target.reason, user_id: userId, subscription_id: subscriptionId || null };
  }
  const out = await demote(db, userId, reason, target);
  return Object.assign({ status: 'processed', user_id: userId, subscription_id: subscriptionId || null }, out);
}

/* Grace: a failed renewal keeps the plan it is for, scoped exactly like a demotion, until the window
   ends. past_due_since records the first failure, so the retries Stripe sends afterwards cannot extend
   it, and a row that already has a later "until" (an annual plan paid through a date) keeps that date.
   The row stays 'active', so every gate the plan opens keeps working; jve_has_tier() reads status and
   "until", so the day after the deadline the plan is closed by the database itself. The hourly
   reconciliation then records that as a demotion, or closes it early when Stripe reports the plan
   unpaid/canceled. */
async function startGrace(db, userId, subscriptionId, tier, reason) {
  if (!userId) return { status: 'ignored', reason: 'no member for this subscription' };
  const target = await demotionTarget(db, userId, subscriptionId, tier);
  if (target.ambiguous) {
    return { status: 'ignored', reason: target.reason, user_id: userId, subscription_id: subscriptionId || null };
  }
  const ids = (target.memberships || []).map(m => Number(m.id)).filter(n => isFinite(n));
  let out = [];
  if (ids.length) {
    out = await rows(db,
      `update public.memberships
          set past_due_since = coalesce(past_due_since, current_date),
              /* GREATEST ignores nulls, so a row with no paid-through date still gets the deadline */
              "until" = greatest("until", coalesce(past_due_since, current_date) + $2::int)
        where id = any($1::bigint[]) and status <> 'expired'
        returning tier, "until"`, [ids, PAYMENT_GRACE_DAYS]);
  }
  return {
    status: 'processed', user_id: userId, subscription_id: subscriptionId || null,
    grace: out.length > 0, grace_until: out.length ? isoDay(out[0].until) : null,
    tiers: out.map(r => r.tier), reason: reason || 'subscription past_due'
  };
}

/* Recovery: the money actually arrived, so the retry state ends now instead of at the next hourly
   repair. Scoped to the subscription the event names — a paid invoice for a placement must never clear
   a plan's grace — and the deadline goes only when grace put it there: a later "until" is a real
   paid-through date (an annual plan) and stays. past_due_since is cleared even if the window lapsed,
   because a paid subscription is entitled again. */
async function clearGrace(db, userId, subscriptionId) {
  if (!userId) return { status: 'ignored', reason: 'paid invoice not tied to a member' };
  if (!subscriptionId) return { status: 'ignored', reason: 'paid invoice names no subscription' };
  const cleared = await rows(db,
    `update public.memberships
        set past_due_since = null,
            /* nullif removes only the deadline grace itself wrote; a real paid-through date stays */
            "until" = nullif("until", past_due_since + $3::int)
      where user_id = $1 and stripe_subscription_id = $2 and past_due_since is not null
      returning tier`, [userId, subscriptionId, PAYMENT_GRACE_DAYS]);
  return {
    status: 'processed', user_id: userId, subscription_id: subscriptionId,
    grace_cleared: cleared.length > 0, tiers: cleared.map(r => r.tier), reason: 'invoice paid'
  };
}

/* ---------- paid placements (site_data 'paid', the doc paid.js renders) ---------- */

const DEFAULT_PAID = {
  featured_events: [], deadline_spotlights: [], organizer_plus: [], directory_sponsor: [],
  newsletter_sponsors: [], featured_vendors: [], vendor_pro: []
};

async function readPaid(db) {
  const r = await rows(db, `select doc, version from public.site_data where key = 'paid'`);
  if (r.length) return { doc: Object.assign({}, DEFAULT_PAID, r[0].doc || {}), version: r[0].version };
  return { doc: JSON.parse(JSON.stringify(DEFAULT_PAID)), version: 0 };
}

/* Read-modify-write of the paid document with the row version as the lock. Two buyers can check out in
   the same second; without the version check the second write would silently drop the first window.
   fn(doc) returns {doc, result} to write, {result} to answer without writing, or null for "no change". */
async function mutatePaid(db, fn) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { doc, version } = await readPaid(db);
    const next = fn(doc);
    if (!next) return null;
    if (!next.doc) return next.result;
    const payload = JSON.stringify(next.doc);
    if (!version) {
      const created = await rows(db,
        `insert into public.site_data (key, doc, version, updated_by, updated_at)
         values ('paid', $1::jsonb, 1, 'stripe-webhook', now())
         on conflict (key) do nothing
         returning version`, [payload]);
      if (created.length) return next.result;
      continue;                     /* another delivery created it first: re-read and re-apply */
    }
    const written = await rows(db,
      `update public.site_data
          set doc = $1::jsonb, version = version + 1, updated_by = 'stripe-webhook', updated_at = now()
        where key = 'paid' and version = $2
        returning version`, [payload, version]);
    if (written.length) return next.result;
  }
  throw new Error('the paid-placement document kept changing under concurrent writes');
}

async function addPlacement(db, userId, tier, object) {
  const spec = PLACEMENTS[tier];
  if (!spec) return null;
  const md = Object.assign({}, (object && object.metadata) || {});
  const sessionId = object && object.id ? String(object.id) : null;
  const subId = object && object.subscription ? String(object.subscription) : null;
  const entry = {
    tier,
    user_id: userId,
    from: today(),
    until: plusDays(spec.days),
    stripe_session_id: sessionId,
    stripe_subscription_id: subId
  };
  ['event_id', 'profile_id', 'name', 'line', 'url', 'logo'].forEach(k => { if (md[k]) entry[k] = md[k]; });
  if (tier === 'newsletter-sponsor') entry.issue_date = entry.from;
  return mutatePaid(db, doc => {
    const list = doc[spec.key] || [];
    /* A retry — or the same checkout arriving as a second event (completed, then async_payment_succeeded)
       — must not buy the window twice: one entry per Stripe checkout session, and one per plan
       subscription (the reconciliation may have written that one first). */
    const already = list.find(e => e && e.user_id === userId && (
      (sessionId && String(e.stripe_session_id || '') === sessionId) ||
      (subId && e.tier === tier && String(e.stripe_subscription_id || '') === subId)));
    if (already) return { result: Object.assign({ reused: true }, already) };
    /* A plan bought again on another subscription (the old one is in grace, or a retry turned into a
       fresh checkout) replaces the windows that subscription owned: one member holds one window per
       plan, the same rule memberships_live_uniq enforces for the membership row. */
    doc[spec.key] = (subId && SUBSCRIPTION_TIERS.indexOf(tier) >= 0
      ? list.filter(e => !(e && e.user_id === userId && e.tier === tier))
      : list).concat([entry]);
    return { doc, result: entry };
  });
}

/* scope = { tiers, subscriptionId }: only that plan's windows go. With no scope nothing is removed —
   a demotion must never sweep up a purchase it did not name. */
async function clearPlacements(db, userId, scope) {
  const s = scope || {};
  const tiers = new Set(s.tiers || []);
  const subId = s.subscriptionId || null;
  if (!tiers.size && !subId) return 0;
  const removed = await mutatePaid(db, doc => {
    let count = 0;
    Object.keys(doc).forEach(k => {
      if (!Array.isArray(doc[k])) return;
      doc[k] = doc[k].filter(e => {
        if (!e || e.user_id !== userId) return true;
        const mine = tiers.has(e.tier) || (subId && String(e.stripe_subscription_id || '') === subId);
        if (mine) count++;
        return !mine;
      });
    });
    return count ? { doc, result: count } : null;
  });
  return removed || 0;
}

/* One live window for a subscription plan, repairing a checkout the webhook never applied (or whose
   window lapsed while the plan stayed paid). Matching is by member, plan and subscription; a window
   another subscription owned is replaced when the plan moves to this one (one window per plan), a live
   window is left exactly as it is, an expired one is extended from today, and no window is invented for
   a plan that does not use one (Organizer Plus is the membership, not a placement). */
async function ensurePlacement(db, userId, tier, subscriptionId, opts) {
  const spec = PLACEMENTS[tier];
  if (!spec || !userId || !subscriptionId) return null;
  const from = today();
  const apply = doc => {
    const list = doc[spec.key] || [];
    const mine = list.filter(e => e && e.user_id === userId && e.tier === tier &&
      (String(e.stripe_subscription_id || '') === String(subscriptionId) || !e.stripe_subscription_id));
    const live = mine.find(e => String(e.until || '') >= from);
    if (live) return { result: { window: 'live', until: live.until } };
    if (mine.length) {
      const last = mine[mine.length - 1];
      last.until = plusDays(spec.days);
      return { doc, result: { window: 'extended', until: last.until } };
    }
    const entry = {
      tier, user_id: userId, from, until: plusDays(spec.days),
      stripe_session_id: null, stripe_subscription_id: String(subscriptionId)
    };
    /* a window another subscription owned for this same plan is superseded, not kept alongside */
    const others = list.filter(e => !(e && e.user_id === userId && e.tier === tier));
    doc[spec.key] = others.concat([entry]);
    return { doc, result: { window: 'created', until: entry.until } };
  };
  if (opts && opts.dryRun) {
    const { doc } = await readPaid(db);
    return apply(doc).result;
  }
  return mutatePaid(db, apply);
}

/* ---------- the event switch ---------- */

async function applyCheckout(db, object, opts) {
  const md = Object.assign({}, object.metadata || {});
  const userId = object.client_reference_id || md.user_id || null;
  if (!userId || !UUID.test(userId)) return { status: 'ignored', reason: 'no client_reference_id (payment not tied to an account)' };
  /* checkout.session.completed also fires for methods that settle later (bank debit, some wallets);
     the plan waits for async_payment_succeeded instead of opening on money that has not arrived. */
  const payment = String(object.payment_status || 'paid');
  if (payment !== 'paid' && payment !== 'no_payment_required') {
    return { status: 'ignored', reason: 'payment not settled (' + payment + ')' };
  }
  const tier = tierOf(object, opts);
  if (!tier) return { status: 'ignored', reason: 'unknown tier (set metadata.tier on the Payment Link)' };
  if (object.customer) {
    await rows(db,
      `insert into public.stripe_customers (customer_id, user_id) values ($1, $2)
       on conflict (customer_id) do update set user_id = excluded.user_id`,
      [String(object.customer), userId]);
  }
  const out = { status: 'processed', tier, user_id: userId };
  if (SUBSCRIPTION_TIERS.indexOf(tier) >= 0) {
    Object.assign(out, await activateMembership(db, userId, tier, object.subscription ? String(object.subscription) : null));
  }
  const placement = await addPlacement(db, userId, tier, object);
  if (placement) { out.placement = placement; }
  return out;
}

async function applySubscription(db, event, object, opts, forceState) {
  const md = Object.assign({}, object.metadata || {});
  const state = (forceState || object.status || '').toLowerCase();
  const subId = subscriptionIdOf(event, object);
  const tier = tierOf(object, opts);
  const customerId = object.customer ? String(object.customer) : null;
  const userId = (md.user_id && UUID.test(md.user_id)) ? md.user_id : await userIdFor(db, subId, customerId);
  if (!userId) return { status: 'ignored', reason: 'subscription not tied to a member' };
  if (['active', 'trialing'].indexOf(state) >= 0) {
    if (!tier || SUBSCRIPTION_TIERS.indexOf(tier) < 0) return { status: 'ignored', reason: 'active subscription with no plan tier' };
    const out = await activateMembership(db, userId, tier, subId);
    return Object.assign({ status: 'processed', tier, user_id: userId, subscription: state, subscription_id: subId }, out);
  }
  if (state === 'past_due') {
    return Object.assign({ subscription: state },
      await startGrace(db, userId, subId, tier, 'subscription past_due'));
  }
  if (ENDED_STATES.has(state)) {
    return Object.assign({ subscription: state }, await demoteFor(db, userId, subId, tier, 'subscription ' + state));
  }
  return { status: 'ignored', reason: 'subscription status ' + (state || 'unknown') };
}

/* ---------- retry + ordering guards ---------- */

/* Which Stripe object's ordering an event belongs to. Events for one subscription can arrive out of
   order (a cancellation before a slow checkout delivery), so the newest event for a subject wins. The
   subscription is read exactly the way subscriptionIdOf reads it, so both agree on what an event names. */
function subjectOf(event, object) {
  const o = object || {};
  const subId = subscriptionIdOf(event, o);
  if (subId) return 'sub:' + subId;
  if (o.object === 'invoice' && o.customer) return 'cus:' + String(o.customer);
  if (o.object === 'checkout.session' && o.id) return 'session:' + String(o.id);
  return null;
}

/* 'run' | 'duplicate'. done/stale are finished; failed/processing did not finish, so the retry runs
   again and the idempotent writes make that harmless. */
async function claimEvent(db, event) {
  const claimed = await rows(db,
    `insert into public.stripe_events (event_id, type, payload, status, attempts, event_created)
     values ($1, $2, $3::jsonb, 'processing', 1, $4)
     on conflict (event_id) do nothing
     returning attempts`,
    [event.id, event.type, JSON.stringify((event.data && event.data.object) || event.data || {}),
      Number.isFinite(Number(event.created)) ? Number(event.created) : null]);
  if (claimed.length) return { mode: 'run', attempts: Number(claimed[0].attempts) || 1 };
  const took = await rows(db,
    `update public.stripe_events
        set status = 'processing', attempts = attempts + 1, last_error = null
      where event_id = $1 and status in ('processing', 'failed')
      returning attempts`, [event.id]);
  return took.length
    ? { mode: 'run', attempts: Number(took[0].attempts) || 1 }
    : { mode: 'duplicate', attempts: null };
}

/* How many redeliveries a failing event gets before it is put down. Stripe retries a 5xx for up to
   three days; this cap means a bug that never clears costs a handful of attempts, not days of them. */
const MAX_ATTEMPTS = Math.max(1, Number(process.env.STRIPE_MAX_ATTEMPTS || 5));

/* Permanent means "the same input will fail identically every time": bad data, a constraint the row
   cannot satisfy, a missing member. Transient means the write could succeed on the next try: a dropped
   connection, a timeout, a deadlock, resources. Unknown errors are treated as transient, because losing
   a real payment is worse than one extra retry. */
const PERMANENT_SQLSTATE = /^(22|23|28|42)/;
const TRANSIENT_SQLSTATE = /^(08|40|53|57|58|XX)/;
function classifyError(err) {
  const code = String((err && (err.code || (err.cause && err.cause.code))) || '');
  if (PERMANENT_SQLSTATE.test(code)) return 'permanent';
  if (TRANSIENT_SQLSTATE.test(code)) return 'transient';
  const message = String((err && err.message) || err || '');
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|connection (terminated|closed|lost)|timeout|deadlock|serialization|too many clients/i.test(message)) return 'transient';
  if (/violates (foreign key|unique|check|not-null)|invalid input syntax|permission denied|does not exist/i.test(message)) return 'permanent';
  return 'transient';
}

async function superseded(db, subject, createdAt) {
  if (!subject || !Number.isFinite(createdAt)) return false;
  const r = await rows(db, `select last_event_at from public.stripe_subjects where subject = $1`, [subject]);
  return r.length ? createdAt < Number(r[0].last_event_at) : false;
}

async function noteSubject(db, subject, createdAt, eventId) {
  if (!subject || !Number.isFinite(createdAt)) return;
  await rows(db,
    `insert into public.stripe_subjects (subject, last_event_at, last_event_id)
     values ($1, $2, $3)
     on conflict (subject) do update
        set last_event_at = greatest(public.stripe_subjects.last_event_at, excluded.last_event_at),
            last_event_id = case
              when excluded.last_event_at >= public.stripe_subjects.last_event_at then excluded.last_event_id
              else public.stripe_subjects.last_event_id end,
            updated_at = now()`,
    [subject, createdAt, eventId]);
}

async function finish(db, eventId, status, lastError, failureKind) {
  await rows(db,
    `update public.stripe_events
        set status = $2, last_error = $3, failure_kind = $4, processed_at = now()
      where event_id = $1`,
    [eventId, status, lastError || null, failureKind || null]);
}

async function applyEvent(db, event, opts) {
  const object = (event.data && event.data.object) || {};
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return applyCheckout(db, object, opts);
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
      return applySubscription(db, event, object, opts);
    case 'customer.subscription.deleted':
      return applySubscription(db, event, object, opts, 'canceled');
    case 'invoice.payment_failed': {
      const subId = subscriptionIdOf(event, object);
      const userId = await userIdFor(db, subId, object.customer ? String(object.customer) : null);
      if (!userId) return { status: 'ignored', reason: 'failed invoice not tied to a member' };
      return startGrace(db, userId, subId, tierOf(object, opts), 'invoice payment failed');
    }
    case 'invoice.payment_succeeded':
    case 'invoice.paid': {
      const subId = subscriptionIdOf(event, object);
      const userId = await userIdFor(db, subId, object.customer ? String(object.customer) : null);
      return clearGrace(db, userId, subId);
    }
    default:
      return { status: 'ignored', reason: 'event type not handled' };
  }
}

/**
 * Apply one Stripe event exactly once.
 * @param {{query:Function}} db  a Postgres client (pg, PGlite, ...)
 * @param {object} event         the parsed webhook event
 * @param {{asRoot?:Function, priceTiers?:object}} opts  asRoot() resets the connection role before writes
 */
async function handleEvent(db, event, opts) {
  const o = opts || {};
  if (!event || !event.id || !event.type) throw new Error('not a Stripe event');
  if (o.asRoot) await o.asRoot();
  const claim = await claimEvent(db, event);
  if (claim.mode === 'duplicate') return { status: 'duplicate', event_id: event.id };
  const attempts = claim.attempts;
  if (attempts > MAX_ATTEMPTS) {
    const why = 'gave up after ' + (attempts - 1) + ' attempts';
    await finish(db, event.id, 'dead', why, 'permanent');
    return { status: 'dead', event_id: event.id, attempts, reason: why };
  }
  const object = (event.data && event.data.object) || {};
  const subject = subjectOf(event, object);
  const createdAt = Number(event.created);
  try {
    if (await superseded(db, subject, createdAt)) {
      await finish(db, event.id, 'stale', 'superseded by a newer ' + subject + ' event');
      return { status: 'stale', event_id: event.id, subject };
    }
    const out = await applyEvent(db, event, o);
    await noteSubject(db, subject, createdAt, event.id);
    await finish(db, event.id, 'done');
    return Object.assign({ event_id: event.id }, out);
  } catch (err) {
    /* Keep the row. A transient failure leaves it retryable; a deterministic one (or one that has used
       up every attempt) is marked dead so the host can answer 200 and Stripe stops redelivering. */
    const kind = classifyError(err);
    const stop = kind === 'permanent' || attempts >= MAX_ATTEMPTS;
    const message = String((err && err.message) || err).slice(0, 500);
    try {
      if (o.asRoot) await o.asRoot();
      await finish(db, event.id, stop ? 'dead' : 'failed', message, stop ? kind : 'transient');
    } catch (_) {}
    if (stop) {
      return { status: 'dead', event_id: event.id, attempts, failure: kind, reason: message };
    }
    throw err;
  }
}

module.exports = {
  SUBSCRIPTION_TIERS, PLACEMENTS, KNOWN_TIERS, AMOUNT_TIERS, MAX_ATTEMPTS, PAYMENT_GRACE_DAYS,
  parseSignature, verifySignature, tierOf, priceTiers, subjectOf, subscriptionIdOf,
  classifyError, demotionTarget, handleEvent, applyCheckout, activateMembership, demote,
  startGrace, clearGrace, addPlacement, clearPlacements, ensurePlacement, readPaid, mutatePaid, isoDay
};
