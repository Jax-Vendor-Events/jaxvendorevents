/* Reconciliation checks (Nov 25 2026). Drives the real stripe-reconcile.js against the real Postgres
   schema (PGlite) with a stand-in Stripe client, so "repairs drift" means the rows the plan gates read
   actually change — and that it reports what it did without guessing. The stand-in serves both the
   subscription list and the paid-checkout list, so a first purchase that left no row on our side at all
   is covered too.
   Run: cd qa && node reconcile_test.cjs                                                    */
const { IDS, freshDb, SEED } = require('./db_setup.cjs');
const FULFILL = require('../stripe-fulfill.js');
const RECONCILE = require('../stripe-reconcile.js');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  -> ' + String(detail).slice(0, 500) : ''}`); }
}

const MEMBER = IDS.vendorA;          /* the account the main story happens on */
const TODAY = new Date().toISOString().slice(0, 10);
const dateOnly = v => (!v ? null : v instanceof Date
  ? new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  : String(v).slice(0, 10));
const plusDays = n => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/* ---------------- Stripe stand-in ---------------- */
const book = {};                     /* customer id -> subscription list, mutated between passes */
const errors = {};                   /* customer id -> message, to prove one failure does not stop the rest */
const checkouts = [];                /* paid checkout sessions Stripe knows about */
let checkoutsError = null;           /* set to fail the whole checkout sweep */
const stripe = {
  async listSubscriptions(customerId) {
    if (errors[customerId]) throw new Error(errors[customerId]);
    return JSON.parse(JSON.stringify(book[customerId] || []));
  },
  async listCheckouts() {
    if (checkoutsError) throw new Error(checkoutsError);
    return JSON.parse(JSON.stringify(checkouts));
  }
};
const sub = (id, opts = {}) => ({
  id, object: 'subscription', customer: opts.customer || 'cus_test',
  status: opts.status || 'active', created: opts.created || 1000,
  metadata: opts.metadata || {},
  items: { data: [{ price: { id: opts.price || 'price_' + id, unit_amount: opts.amount == null ? 2900 : opts.amount } }] }
});

/* ---------------- helpers against the real rows ---------------- */
let db;
const run = opts => RECONCILE.reconcile(db, Object.assign({ stripe }, opts || {}));
const actionOf = (report, action, uid, tier) => report.changes.find(c =>
  c.action === action && (!uid || c.user_id === uid) && (!tier || c.tier === tier));
const memRows = async (uid, tier) => (await db.query(
  `select status, "until", past_due_since, stripe_subscription_id from public.memberships
    where user_id = $1 and tier = $2 order by id`, [uid, tier])).rows;
const tiersOf = async uid => (await db.query(
  `select tier from public.memberships
    where user_id = $1 and status = 'active' and ("until" is null or "until" >= current_date)
      and (starts_on is null or starts_on <= current_date) order by tier`, [uid])).rows.map(r => r.tier);
const windows = async (uid, tier) => {
  const { doc } = await FULFILL.readPaid(db);
  return Object.keys(doc).reduce((n, k) => n + (Array.isArray(doc[k])
    ? doc[k].filter(e => e && e.user_id === uid && (!tier || e.tier === tier)).length : 0), 0);
};
const mapped = async customerId => (await db.query(
  `select user_id from public.stripe_customers where customer_id = $1`, [customerId])).rows[0] || null;
const skippedFor = (report, reason, uid) => report.skipped.find(s =>
  String(s.reason || '').includes(reason) && (!uid || s.user_id === uid));

/* the checkout object a dead delivery carried (stored as stripe_events.payload by the webhook) */
const checkoutObject = opts => ({
  id: opts.session, object: 'checkout.session', mode: opts.mode || 'subscription',
  amount_total: opts.amount == null ? 2900 : opts.amount, currency: 'usd',
  customer: opts.customer, subscription: opts.subscription || null,
  client_reference_id: opts.user || null, payment_status: opts.payment || 'paid',
  created: opts.created || 1000, metadata: opts.metadata || {}
});
async function deadDelivery(opts) {
  await db.query(
    `insert into public.stripe_events (event_id, type, payload, status, attempts, failure_kind, last_error)
     values ($1, 'checkout.session.completed', $2::jsonb, 'dead', 5, 'transient', 'gave up after 4 attempts')`,
    [opts.id, JSON.stringify(checkoutObject(opts))]);
}
function checkout(opts) {
  return {
    id: opts.id, created: opts.created || 1000, object: 'event', type: 'checkout.session.completed',
    data: { object: checkoutObject(opts) }
  };
}

(async () => {
  db = await freshDb();
  await db.exec(SEED);

  check('the member starts with no Stripe customer mapping and no plan',
    !(await mapped('cus_rec')) && (await tiersOf(MEMBER)).length === 0);

  /* ---- 1. a webhook that gave up: paid in Stripe, nothing on the site -------------------------- */
  await deadDelivery({
    id: 'evt_rec_dead', session: 'cs_rec_pro', customer: 'cus_rec',
    subscription: 'sub_rec_pro', user: MEMBER, amount: 600
  });
  book.cus_rec = [sub('sub_rec_pro', { customer: 'cus_rec', amount: 600, created: 100 })];

  let report = await run();
  check('the pass finds the customer the dead delivery named', report.customers === 1, JSON.stringify({ customers: report.customers }));
  check('it reports the dead event it is repairing',
    report.dead_events.some(e => e.event_id === 'evt_rec_dead' && e.failure_kind === 'transient' && e.attempts === 5),
    JSON.stringify(report.dead_events));
  check('the report says which deliveries are dead rather than still being retried',
    (report.dead_events.find(e => e.event_id === 'evt_rec_dead') || {}).status === 'dead',
    JSON.stringify(report.dead_events));
  check('a dead delivery is an alert candidate once, until the pass that reported it is recorded',
    RECONCILE.unreportedDeadEvents(report.dead_events, []).some(e => e.event_id === 'evt_rec_dead') &&
    RECONCILE.unreportedDeadEvents(report.dead_events, ['evt_rec_dead']).every(e => e.event_id !== 'evt_rec_dead'),
    JSON.stringify(RECONCILE.unreportedDeadEvents(report.dead_events, []).map(e => e.event_id)));
  check('the missing customer → member mapping is written as part of the repair',
    !!actionOf(report, 'map-customer') && (await mapped('cus_rec')).user_id === MEMBER,
    JSON.stringify(report.changes));
  check('the paid plan is activated from Stripe',
    !!actionOf(report, 'activate-membership', MEMBER, 'vendor-pro') && (await tiersOf(MEMBER)).join(',') === 'vendor-pro',
    JSON.stringify({ tiers: await tiersOf(MEMBER), changes: report.changes }));
  const proRow = (await memRows(MEMBER, 'vendor-pro'))[0];
  check('the membership is active, tied to the subscription and has no end date',
    !!proRow && proRow.status === 'active' && proRow.stripe_subscription_id === 'sub_rec_pro' && !proRow.until,
    JSON.stringify(proRow));
  check('the plan’s placement window is created for the gates and the PRO badge',
    (await windows(MEMBER, 'vendor-pro')) === 1 && !!actionOf(report, 'placement-created', MEMBER, 'vendor-pro'),
    JSON.stringify({ windows: await windows(MEMBER, 'vendor-pro'), changes: report.changes }));
  check('a clean pass reports itself as ok', report.ok === true && report.failures.length === 0, JSON.stringify(report.failures));

  /* ---- 2. a second pass changes nothing -------------------------------------------------------- */
  report = await run();
  check('a second pass finds nothing left to repair', report.changed === 0, JSON.stringify(report.changes));
  check('the repaired rows were not duplicated', (await memRows(MEMBER, 'vendor-pro')).length === 1 &&
    (await windows(MEMBER, 'vendor-pro')) === 1, JSON.stringify({ rows: await memRows(MEMBER, 'vendor-pro') }));

  /* ---- 3. a missed delivery for a customer the webhook already knows --------------------------- */
  book.cus_rec.push(sub('sub_rec_org', { customer: 'cus_rec', amount: 2900, created: 200 }));
  report = await run();
  check('a subscription Stripe has but no webhook ever delivered is activated',
    !!actionOf(report, 'activate-membership', MEMBER, 'organizer-plus') &&
    (await tiersOf(MEMBER)).sort().join(',') === 'organizer-plus,vendor-pro',
    JSON.stringify({ tiers: await tiersOf(MEMBER), changes: report.changes }));
  check('Organizer Plus gets no placement window it does not use',
    (await windows(MEMBER, 'organizer-plus')) === 0, String(await windows(MEMBER, 'organizer-plus')));

  /* a separately bought spot, delivered normally: reconciliation must never touch it */
  await FULFILL.handleEvent(db, checkout({
    id: 'evt_rec_featured', session: 'cs_rec_featured', mode: 'payment', amount: 2000,
    customer: 'cus_rec', user: MEMBER, metadata: { tier: 'featured-event', event_id: 'ev-open' }
  }), {});
  check('the separately bought placement exists before the cancellation',
    (await windows(MEMBER, 'featured-event')) === 1, String(await windows(MEMBER, 'featured-event')));

  /* ---- 4. a missed cancellation: Stripe says one plan ended, the site still has it ------------- */
  book.cus_rec = book.cus_rec.map(s => (s.id === 'sub_rec_pro' ? Object.assign({}, s, { status: 'canceled' }) : s));
  report = await run();
  check('the ended subscription is demoted through the scoped path',
    !!actionOf(report, 'demote-membership', MEMBER, 'vendor-pro') &&
    actionOf(report, 'demote-membership', MEMBER, 'vendor-pro').status === 'canceled',
    JSON.stringify(report.changes));
  check('the other plan survives, still active and gated',
    (await tiersOf(MEMBER)).join(',') === 'organizer-plus', JSON.stringify(await tiersOf(MEMBER)));
  check('the demoted plan keeps one history row, expired',
    (await memRows(MEMBER, 'vendor-pro')).length === 1 && (await memRows(MEMBER, 'vendor-pro'))[0].status === 'expired',
    JSON.stringify(await memRows(MEMBER, 'vendor-pro')));
  check('only that plan’s window is cleared', (await windows(MEMBER, 'vendor-pro')) === 0,
    String(await windows(MEMBER, 'vendor-pro')));
  check('the separately bought placement survives the reconciliation',
    (await windows(MEMBER, 'featured-event')) === 1, String(await windows(MEMBER, 'featured-event')));
  report = await run();
  check('a plan already demoted is not demoted again on the next pass',
    report.changed === 0, JSON.stringify(report.changes));

  /* ---- 5. the payment recovers: the plan comes back, window and all --------------------------- */
  book.cus_rec = book.cus_rec.map(s => (s.id === 'sub_rec_pro' ? Object.assign({}, s, { status: 'active' }) : s));
  report = await run();
  check('a subscription that starts paying again is reactivated',
    !!actionOf(report, 'activate-membership', MEMBER, 'vendor-pro') &&
    (await tiersOf(MEMBER)).sort().join(',') === 'organizer-plus,vendor-pro',
    JSON.stringify({ tiers: await tiersOf(MEMBER), changes: report.changes }));
  check('its placement window is restored, exactly one',
    (await windows(MEMBER, 'vendor-pro')) === 1 && !!actionOf(report, 'placement-created', MEMBER, 'vendor-pro'),
    String(await windows(MEMBER, 'vendor-pro')));

  /* ---- 6. a lapsed window with the plan still paid: extend, do not duplicate ------------------ */
  await FULFILL.mutatePaid(db, doc => {
    (doc.vendor_pro || []).forEach(e => { if (e.user_id === MEMBER) e.until = '2020-01-01'; });
    return { doc };
  });
  report = await run();
  const extended = actionOf(report, 'placement-extended', MEMBER, 'vendor-pro');
  check('a lapsed window is extended from today', !!extended && extended.until >= TODAY, JSON.stringify(report.changes));
  check('extending leaves exactly one window', (await windows(MEMBER, 'vendor-pro')) === 1,
    String(await windows(MEMBER, 'vendor-pro')));

  /* ---- 7. dry run: the same report, no writes ------------------------------------------------- */
  await deadDelivery({
    id: 'evt_rec_dry', session: 'cs_rec_dry', customer: 'cus_dry',
    subscription: 'sub_dry', user: IDS.vendorB, amount: 600
  });
  book.cus_dry = [sub('sub_dry', { customer: 'cus_dry', amount: 600 })];
  const dry = await run({ dryRun: true });
  check('a dry run reports the repair it would make',
    dry.dry_run === true && !!actionOf(dry, 'activate-membership', IDS.vendorB, 'vendor-pro'),
    JSON.stringify(dry.changes));
  check('a dry run writes no mapping, membership or window',
    !(await mapped('cus_dry')) && (await memRows(IDS.vendorB, 'vendor-pro')).length === 0 &&
    (await windows(IDS.vendorB)) === 0,
    JSON.stringify({ mapping: await mapped('cus_dry'), tiers: await tiersOf(IDS.vendorB) }));

  /* ---- 8. one unreadable customer does not stop the rest ------------------------------------- */
  await db.query(`insert into public.stripe_customers (customer_id, user_id) values ('cus_err', $1)`, [IDS.org]);
  errors.cus_err = 'stripe 500: upstream timeout';
  report = await run();
  check('a customer Stripe could not be asked about is reported as a failure',
    report.failures.length === 1 && report.failures[0].customer_id === 'cus_err' && report.ok === false,
    JSON.stringify(report.failures));
  check('the other customers are still repaired in that same pass',
    !!actionOf(report, 'activate-membership', IDS.vendorB, 'vendor-pro') &&
    (await tiersOf(IDS.vendorB)).join(',') === 'vendor-pro' &&
    (await mapped('cus_dry')) && (await mapped('cus_dry')).user_id === IDS.vendorB,
    JSON.stringify({ tiers: await tiersOf(IDS.vendorB), changes: report.changes }));

  /* ---- 9. it repairs only what it can prove --------------------------------------------------- */
  await deadDelivery({
    id: 'evt_rec_unknown', session: 'cs_rec_unknown', customer: 'cus_unknown',
    subscription: 'sub_unknown', user: IDS.vendorC, amount: 1000
  });
  book.cus_unknown = [sub('sub_unknown', { customer: 'cus_unknown', price: 'price_elsewhere', amount: 1000 })];
  await deadDelivery({
    id: 'evt_rec_orphan', session: 'cs_rec_orphan', customer: 'cus_orphan', subscription: 'sub_orphan'
  });
  book.cus_orphan = [sub('sub_orphan', { customer: 'cus_orphan', amount: 600 })];

  /* a normal delivery the site believes, for a subscription Stripe will not return */
  await FULFILL.handleEvent(db, checkout({
    id: 'evt_rec_gone', session: 'cs_rec_gone', customer: 'cus_gone',
    subscription: 'sub_gone', user: IDS.vendorD
  }), {});
  book.cus_gone = [];

  /* a manual grant: active row, no subscription, so no subscription can ever vouch for it */
  await db.query(`insert into public.stripe_customers (customer_id, user_id) values ('cus_manual', $1)`, [IDS.pro]);
  book.cus_manual = [];

  report = await run();
  check('a live subscription whose plan cannot be resolved is reported, not invented',
    !!skippedFor(report, 'no recognised plan', IDS.vendorC) && (await memRows(IDS.vendorC, 'organizer-plus')).length === 0 &&
    (await tiersOf(IDS.vendorC)).length === 0,
    JSON.stringify({ skipped: report.skipped, tiers: await tiersOf(IDS.vendorC) }));
  check('a customer with no member is reported, not guessed',
    !!skippedFor(report, 'not linked to a member'), JSON.stringify(report.skipped));
  check('a membership whose subscription Stripe does not return is left alone and reported',
    !!skippedFor(report, 'not in Stripe', IDS.vendorD) &&
    (await tiersOf(IDS.vendorD)).join(',') === 'organizer-plus',
    JSON.stringify({ skipped: report.skipped, tiers: await tiersOf(IDS.vendorD) }));
  check('a manual membership (no subscription) is never touched and never reported as drift',
    (await tiersOf(IDS.pro)).join(',') === 'vendor-pro' && !report.changes.some(c => c.user_id === IDS.pro),
    JSON.stringify({ changes: report.changes, tiers: await tiersOf(IDS.pro) }));

  /* ---- 10. settled state: a pass is cheap and quiet ------------------------------------------- */
  report = await run();
  check('nothing is left to repair once the drift is gone',
    report.changed === 0, JSON.stringify(report.changes));
  check('the unreadable customer is still the only failure', report.failures.length === 1 && report.ok === false,
    JSON.stringify(report.failures));
  check('the dead events stay visible in every report', report.dead_events.length >= 4,
    JSON.stringify(report.dead_events.map(e => e.event_id)));

  /* ---- 11. a first purchase whose webhook never arrived at all -------------------------------- */
  const BUYER = 'ffffffff-0000-4000-8000-000000000006';
  await db.query(`insert into auth.users (id, email) values ($1, 'first@checkout.test')`, [BUYER]);
  const repairRow = async sessionId => (await db.query(
    `select event_id, status from public.stripe_events where event_id = $1`,
    ['reconcile:checkout:' + sessionId])).rows;

  check('the buyer starts with nothing: no mapping, no delivery, no plan',
    !(await mapped('cus_first')) && (await repairRow('cs_first')).length === 0 &&
    (await tiersOf(BUYER)).length === 0,
    JSON.stringify({ mapping: await mapped('cus_first'), tiers: await tiersOf(BUYER) }));

  checkouts.push(checkoutObject({
    session: 'cs_first', customer: 'cus_first', subscription: 'sub_first', user: BUYER, amount: 600
  }));
  book.cus_first = [sub('sub_first', { customer: 'cus_first', amount: 600 })];
  report = await run();
  check('a paid checkout no delivery ever touched is discovered from Stripe',
    report.checkouts_seen === 1 && !!actionOf(report, 'recover-checkout', BUYER, 'vendor-pro'),
    JSON.stringify({ seen: report.checkouts_seen, changes: report.changes }));
  check('the plan it bought is live, with its window and its customer mapping',
    (await tiersOf(BUYER)).join(',') === 'vendor-pro' && (await windows(BUYER, 'vendor-pro')) === 1 &&
    !!((await mapped('cus_first')) || {}).user_id && (await mapped('cus_first')).user_id === BUYER,
    JSON.stringify({ tiers: await tiersOf(BUYER), windows: await windows(BUYER, 'vendor-pro'), mapping: await mapped('cus_first') }));
  check('the repair is recorded as a done delivery, so it is applied exactly once',
    (await repairRow('cs_first')).some(e => e.status === 'done'), JSON.stringify(await repairRow('cs_first')));

  report = await run();
  check('the next pass leaves the repaired checkout alone', report.changed === 0,
    JSON.stringify(report.changes));

  checkouts.push(checkoutObject({
    session: 'cs_first_spot', mode: 'payment', amount: 2000, customer: 'cus_first', user: BUYER,
    metadata: { tier: 'featured-event', event_id: 'ev-first' }
  }));
  report = await run();
  check('a one-off placement bought in a checkout no delivery applied is granted too',
    !!actionOf(report, 'recover-checkout', BUYER, 'featured-event') &&
    (await windows(BUYER, 'featured-event')) === 1,
    JSON.stringify({ changes: report.changes, windows: await windows(BUYER, 'featured-event') }));

  /* a session whose real delivery did land, an async one that has not paid yet, and one with no member */
  checkouts.push(checkoutObject({
    session: 'cs_rec_featured', mode: 'payment', amount: 2000, customer: 'cus_rec', user: MEMBER,
    metadata: { tier: 'featured-event', event_id: 'ev-open' }
  }));
  checkouts.push(checkoutObject({
    session: 'cs_first_unpaid', customer: 'cus_first', subscription: 'sub_first', user: BUYER,
    amount: 600, payment: 'unpaid'
  }));
  checkouts.push(checkoutObject({ session: 'cs_first_nomember', customer: 'cus_nomember', amount: 600 }));
  report = await run();
  check('an already-delivered checkout is not applied twice',
    !actionOf(report, 'recover-checkout', MEMBER, 'featured-event') &&
    (await windows(MEMBER, 'featured-event')) === 1,
    JSON.stringify({ changes: report.changes, windows: await windows(MEMBER, 'featured-event') }));
  check('an unpaid (async) checkout is left for its payment to settle',
    (await repairRow('cs_first_unpaid')).length === 0 && report.checkouts_seen === 4 &&
    (await windows(BUYER, 'vendor-pro')) === 1,
    JSON.stringify({ seen: report.checkouts_seen, windows: await windows(BUYER, 'vendor-pro') }));
  check('a paid checkout with no member is reported, not guessed',
    !!report.skipped.find(s => s.session_id === 'cs_first_nomember' && /not tied to a member/.test(s.reason)),
    JSON.stringify(report.skipped));

  checkouts.push(checkoutObject({
    session: 'cs_first_dry', customer: 'cus_first_dry', subscription: 'sub_first_dry',
    user: IDS.vendorC, amount: 2900
  }));
  const dryCheckout = await run({ dryRun: true });
  check('a dry run reports the checkout it would repair and writes nothing',
    dryCheckout.dry_run === true && !!actionOf(dryCheckout, 'recover-checkout', IDS.vendorC, 'organizer-plus') &&
    (await repairRow('cs_first_dry')).length === 0 && (await tiersOf(IDS.vendorC)).length === 0,
    JSON.stringify({ changes: dryCheckout.changes, tiers: await tiersOf(IDS.vendorC) }));

  checkoutsError = 'stripe 500: upstream timeout';
  report = await run();
  check('a failed checkout sweep is reported without stopping the subscription pass',
    report.ok === false && report.failures.some(f => f.scope === 'checkout discovery') && report.customers > 0,
    JSON.stringify(report.failures));
  checkoutsError = null;

  /* ---- 12. the webhook and the repair agree on what "no longer paid" means -------------------- */
  await FULFILL.handleEvent(db, {
    id: 'evt_rec_paused', created: 9000, object: 'event', type: 'customer.subscription.updated',
    data: { object: sub('sub_dry', { customer: 'cus_dry', status: 'paused', amount: 600 }) }
  }, {});
  check('the webhook closes a paused plan, the state the repair already treats as ended',
    (await tiersOf(IDS.vendorB)).length === 0, JSON.stringify(await tiersOf(IDS.vendorB)));

  /* ---- 13. the HTTP client the workflow actually uses ----------------------------------------- */
  const calls = [];
  const client = RECONCILE.stripeClient({
    secretKey: 'rk_test',
    fetchImpl: async (url, init) => {
      calls.push({ url, auth: init.headers.authorization });
      const u = new URL(url);
      const secondPage = u.searchParams.get('starting_after') === 'sub_1';
      return {
        ok: true, status: 200, statusText: 'OK',
        async json() {
          return u.pathname === '/v1/subscriptions'
            ? (secondPage ? { data: [{ id: 'sub_2' }], has_more: false } : { data: [{ id: 'sub_1' }], has_more: true })
            : { data: [{ id: 'cs_1' }], has_more: false };
        }
      };
    }
  });
  const listed = await client.listSubscriptions('cus_x');
  const subUrl = new URL(calls[0].url);
  check('the client lists a customer’s subscriptions, all statuses, and follows the pages',
    listed.map(s => s.id).join(',') === 'sub_1,sub_2' && calls.length === 2 &&
    subUrl.pathname === '/v1/subscriptions' && subUrl.searchParams.get('customer') === 'cus_x' &&
    subUrl.searchParams.get('status') === 'all' && calls[0].auth === 'Bearer rk_test',
    JSON.stringify(calls));
  const found = await client.listCheckouts({ since: 1700000000 });
  const checkoutUrl = new URL(calls[calls.length - 1].url);
  check('the client asks Stripe for the completed checkouts since the window',
    found.length === 1 && checkoutUrl.pathname === '/v1/checkout/sessions' &&
    checkoutUrl.searchParams.get('status') === 'complete' &&
    checkoutUrl.searchParams.get('created[gte]') === '1700000000',
    JSON.stringify(calls[calls.length - 1]));
  let noKey = null, apiError = null;
  try { RECONCILE.stripeClient({ secretKey: '', fetchImpl: async () => ({}) }); } catch (e) { noKey = String(e.message); }
  const refused = RECONCILE.stripeClient({
    secretKey: 'rk_test',
    fetchImpl: async () => ({ ok: false, status: 401, statusText: 'Unauthorized',
      json: async () => ({ error: { message: 'Invalid API Key provided' } }) })
  });
  try { await refused.listSubscriptions('cus_x'); } catch (e) { apiError = String(e.message); }
  check('the client refuses to run without a key and carries Stripe’s own error message',
    noKey === 'STRIPE_SECRET_KEY is required' && apiError === 'stripe 401: Invalid API Key provided',
    noKey + ' | ' + apiError);

  /* ---- 14. one plan, one live row: a second delivery can never stack it ------------------------ */
  const RACER = 'ffffffff-0000-4000-8000-000000000007';
  await db.query(`insert into auth.users (id, email) values ($1, 'race@concurrent.test')`, [RACER]);
  const firstBuy = await FULFILL.activateMembership(db, RACER, 'vendor-pro', 'sub_race_a');
  const secondBuy = await FULFILL.activateMembership(db, RACER, 'vendor-pro', 'sub_race_b');
  check('activating a plan the member already holds updates that row instead of stacking a second',
    firstBuy.membership === 'created' && secondBuy.membership === 'updated' &&
    (await memRows(RACER, 'vendor-pro')).length === 1,
    JSON.stringify({ firstBuy, secondBuy, rows: await memRows(RACER, 'vendor-pro') }));
  let stacked = null;
  try {
    await db.query(`insert into public.memberships (user_id, tier, status, starts_on)
                    values ($1, 'vendor-pro', 'active', current_date)`, [RACER]);
  } catch (e) { stacked = e.code; }
  check('the database itself refuses a second live row for the same member and plan',
    stacked === '23505', String(stacked));

  /* ---- 15. the delivery log is trimmed, so it cannot grow without bound ------------------------ */
  const eventRow = (id, status, ageDays) => db.query(
    `insert into public.stripe_events (event_id, type, payload, status, attempts, received_at)
     values ($1, 'checkout.session.completed', '{}'::jsonb, $2, 1, now() - make_interval(days => $3::int))`,
    [id, status, ageDays]);
  const trimRows = async () => (await db.query(
    `select event_id from public.stripe_events where event_id like 'evt_trim_%' order by event_id`)).rows.map(r => r.event_id);

  await eventRow('evt_trim_done', 'done', 120);
  await eventRow('evt_trim_stale', 'stale', 120);
  await eventRow('evt_trim_dead', 'dead', 120);
  await eventRow('evt_trim_edge', 'done', 89);
  await eventRow('evt_trim_keep', 'done', 0);
  report = await run();
  check('deliveries past the 90-day window are deleted, whatever their status, and the 89th day kept',
    report.trimmed === 3 && (await trimRows()).join(',') === 'evt_trim_edge,evt_trim_keep',
    JSON.stringify({ trimmed: report.trimmed, left: await trimRows() }));
  report = await run();
  check('a pass with nothing old enough deletes nothing', report.trimmed === 0, String(report.trimmed));
  await eventRow('evt_trim_dry', 'done', 120);
  const dryTrim = await run({ dryRun: true });
  check('a dry run counts what it would trim and deletes nothing',
    dryTrim.trimmed === 1 && (await trimRows()).join(',') === 'evt_trim_dry,evt_trim_edge,evt_trim_keep',
    JSON.stringify({ trimmed: dryTrim.trimmed, left: await trimRows() }));

  /* ---- 16. a declined renewal keeps the plan until it is unpaid/canceled or out of grace -------- */
  const GRACE = 'ffffffff-0000-4000-8000-000000000008';
  await db.query(`insert into auth.users (id, email) values ($1, 'grace@retry.test')`, [GRACE]);
  await db.query(`insert into public.stripe_customers (customer_id, user_id) values ('cus_grace', $1)`, [GRACE]);
  book.cus_grace = [sub('sub_grace', { customer: 'cus_grace', amount: 600 })];
  report = await run();
  check('the grace member starts on a live plan', (await tiersOf(GRACE)).join(',') === 'vendor-pro',
    JSON.stringify(await tiersOf(GRACE)));

  await FULFILL.handleEvent(db, {
    id: 'evt_grace_failed', created: 11000, object: 'event', type: 'invoice.payment_failed',
    data: { object: { id: 'in_grace_1', object: 'invoice', customer: 'cus_grace', subscription: 'sub_grace' } }
  }, {});
  const graceRow = async () => (await db.query(
    `select status, "until", past_due_since, stripe_subscription_id from public.memberships
      where user_id = $1 and tier = 'vendor-pro' order by id limit 1`, [GRACE])).rows[0];
  const firstGrace = await graceRow();
  check('a failed renewal keeps the plan active and puts a deadline on the row',
    !!firstGrace && firstGrace.status === 'active' && dateOnly(firstGrace.past_due_since) === TODAY &&
    dateOnly(firstGrace.until) === plusDays(FULFILL.PAYMENT_GRACE_DAYS) &&
    (await tiersOf(GRACE)).join(',') === 'vendor-pro',
    JSON.stringify({ row: firstGrace, tiers: await tiersOf(GRACE) }));

  book.cus_grace = [sub('sub_grace', { customer: 'cus_grace', amount: 600, status: 'past_due' })];
  report = await run();
  check('a reconciliation pass leaves a plan that is still inside its window alone',
    report.changed === 0 && (await graceRow()).status === 'active' &&
    (await tiersOf(GRACE)).join(',') === 'vendor-pro',
    JSON.stringify({ changes: report.changes, row: await graceRow() }));

  await db.query(`update public.memberships set past_due_since = current_date - 8, "until" = current_date - 1
                   where user_id = $1 and tier = 'vendor-pro'`, [GRACE]);
  check('the database closes the plan the day after the window, without any pass running',
    (await tiersOf(GRACE)).length === 0 && (await graceRow()).status === 'active',
    JSON.stringify({ row: await graceRow(), tiers: await tiersOf(GRACE) }));
  report = await run();
  check('the next pass records the lapsed window as a demotion',
    !!actionOf(report, 'demote-membership', GRACE, 'vendor-pro') && (await graceRow()).status === 'expired',
    JSON.stringify({ changes: report.changes, row: await graceRow() }));

  book.cus_grace = [sub('sub_grace', { customer: 'cus_grace', amount: 600 })];
  report = await run();
  const recovered = await graceRow();
  check('paying again clears the grace marker and restores the open-ended plan',
    !!actionOf(report, 'activate-membership', GRACE, 'vendor-pro') && recovered.status === 'active' &&
    !recovered.past_due_since && !recovered.until && (await tiersOf(GRACE)).join(',') === 'vendor-pro',
    JSON.stringify({ changes: report.changes, row: recovered }));

  /* a failure the webhook never delivered: the pass starts the clock instead of trusting a deadline */
  await FULFILL.handleEvent(db, {
    id: 'evt_grace_cancelled', created: 12000, object: 'event', type: 'customer.subscription.deleted',
    data: { object: { id: 'sub_grace', object: 'subscription', customer: 'cus_grace', status: 'canceled', metadata: {} } }
  }, {});
  await FULFILL.handleEvent(db, {
    id: 'evt_grace_rebuy', created: 12001, object: 'event', type: 'checkout.session.completed',
    data: { object: checkoutObject({
      session: 'cs_grace_rebuy', customer: 'cus_grace', subscription: 'sub_grace', user: GRACE, amount: 600
    }) }
  }, {});
  book.cus_grace = [sub('sub_grace', { customer: 'cus_grace', amount: 600, status: 'past_due' })];
  report = await run();
  check('a past_due subscription whose failure delivery was missed gets its window now, not a demotion',
    !!actionOf(report, 'grace-started', GRACE, 'vendor-pro') && !!(await graceRow()).past_due_since &&
    dateOnly((await graceRow()).until) === plusDays(FULFILL.PAYMENT_GRACE_DAYS) &&
    (await tiersOf(GRACE)).join(',') === 'vendor-pro',
    JSON.stringify({ changes: report.changes, row: await graceRow() }));

  await db.close();
  console.log(`\n${fail === 0 ? 'RECONCILE TEST PASSED' : fail + ' RECONCILE CHECK(S) FAILED'}  (${pass} passed, ${fail} failed)`);
  process.exitCode = fail === 0 ? 0 : 1;
})().catch(async e => {
  console.error('HARNESS ERROR:', e && e.stack || e);
  process.exitCode = 1;
  try { await db.close(); } catch (_) {}
});
