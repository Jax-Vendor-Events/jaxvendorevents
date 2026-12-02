/* Stripe fulfillment checks (Nov 25 2026). Drives the REAL webhook route on the harness server with
   locally signed events (a test signing secret, never a live key), then reads the same rows the plan
   gates read, and finally renders the actual gated page (desk.html) through jsdom so "reachable" means
   the desk paints for the member and the paywall paints again after a cancellation.
   Run: cd qa && node stripe_test.cjs                                                  */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { JSDOM, VirtualConsole } = require('jsdom');
const { IDS, freshDb, asRoot, SEED } = require('./db_setup.cjs');
const FULFILL = require('../stripe-fulfill.js');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.STRIPE_TEST_PORT || 3111);
const BASE = 'http://127.0.0.1:' + PORT;
const SECRET = 'whsec_test_' + crypto.randomBytes(12).toString('hex');
const MEMBER = IDS.vendorD;          /* free vendor in the seed: no plan, so every flip is real */
const MEMBER_EMAIL = 'jams@oldgrove.test';

let pass = 0, fail = 0;
const check = (name, ok, detail) => {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  -> ' + String(detail).slice(0, 400) : ''}`); }
};

/* ---------------- tiny HTTP client ---------------- */
function call(method, pathname, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: pathname, method,
      headers: Object.assign({ 'content-type': 'application/json' }, opts.headers || {}),
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch (_) { body = raw; }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}
const get = (p, h) => call('GET', p, { headers: h });
const post = (p, body, h) => call('POST', p, { headers: h, body });

function sign(body, secret, t) {
  const stamp = t || Math.floor(Date.now() / 1000);
  const mac = crypto.createHmac('sha256', secret || SECRET).update(`${stamp}.${body}`).digest('hex');
  return `t=${stamp},v1=${mac}`;
}
function deliver(event, opts = {}) {
  const body = JSON.stringify(event);
  const header = opts.header !== undefined ? opts.header
    : sign(body, opts.secret || SECRET, opts.t);
  return post('/stripe/webhook', body, { 'stripe-signature': header });
}
const tiersOf = uid => get('/rest/v1/rpc/my_tiers', { 'x-jve-uid': uid }).then(r => r.body || []);
const stateOf = uid => get('/jve/state?uid=' + uid).then(r => r.body);
const plusDays = n => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
/* how many live windows of one tier a member holds, across every bucket of the paid document */
const placementCount = (state, uid, tier) => {
  const doc = (state && state.paid) || {};
  return Object.keys(doc).reduce((n, k) => n + (Array.isArray(doc[k])
    ? doc[k].filter(e => e && e.user_id === uid && (!tier || e.tier === tier)).length : 0), 0);
};
const planRows = (state, uid, tier) => ((state && state.memberships) || []).filter(m => m.tier === tier);
const eventsIn = (state, id) => ((state && state.events) || []).filter(e => e.event_id === id);

/* ---------------- events (shapes match Stripe's) ---------------- */
const checkoutOrg = {
  id: 'evt_test_checkout_org', created: 1000, object: 'event', type: 'checkout.session.completed',
  data: { object: {
    id: 'cs_test_org', object: 'checkout.session', mode: 'subscription', amount_total: 2900,
    currency: 'usd', customer: 'cus_test_1', subscription: 'sub_test_1',
    client_reference_id: MEMBER, payment_status: 'paid', metadata: {},
  } },
};
const checkoutFeatured = {
  id: 'evt_test_checkout_featured', created: 1200, object: 'event', type: 'checkout.session.completed',
  data: { object: {
    id: 'cs_test_featured', object: 'checkout.session', mode: 'payment', amount_total: 2000,
    currency: 'usd', customer: 'cus_test_1', client_reference_id: MEMBER,
    payment_status: 'paid', metadata: { tier: 'featured-event', event_id: 'ev-open' },
  } },
};
const cancelSub = {
  id: 'evt_test_sub_deleted', created: 2000, object: 'event', type: 'customer.subscription.deleted',
  data: { object: { id: 'sub_test_1', object: 'subscription', customer: 'cus_test_1', status: 'canceled', metadata: {} } },
};
const checkoutPro = {
  id: 'evt_test_checkout_pro', created: 3000, object: 'event', type: 'checkout.session.completed',
  data: { object: {
    id: 'cs_test_pro', object: 'checkout.session', mode: 'subscription', amount_total: 600,
    currency: 'usd', customer: 'cus_test_1', subscription: 'sub_test_2',
    client_reference_id: MEMBER, payment_status: 'paid', metadata: {},
  } },
};
const paymentFailed = {
  id: 'evt_test_payment_failed', created: 3500, object: 'event', type: 'invoice.payment_failed',
  data: { object: { id: 'in_test_1', object: 'invoice', customer: 'cus_test_1', subscription: 'sub_test_2' } },
};
const badSignatureEvent = {
  id: 'evt_test_bad_signature', created: 1300, object: 'event', type: 'checkout.session.completed',
  data: { object: {
    id: 'cs_test_bad', object: 'checkout.session', mode: 'subscription', amount_total: 2900,
    customer: 'cus_test_bad', subscription: 'sub_test_bad',
    client_reference_id: MEMBER, metadata: {},
  } },
};

/* the same purchase arriving again as a second event for the same checkout session */
const featuredAsync = {
  id: 'evt_test_featured_async', created: 1300, object: 'event', type: 'checkout.session.async_payment_succeeded',
  data: { object: {
    id: 'cs_test_featured', object: 'checkout.session', mode: 'payment', amount_total: 2000,
    currency: 'usd', customer: 'cus_test_1', client_reference_id: MEMBER,
    payment_status: 'paid', metadata: { tier: 'featured-event', event_id: 'ev-open' },
  } },
};
/* a checkout whose money has not settled yet (bank debit): completed, but payment_status unpaid */
const unpaidCheckout = {
  id: 'evt_test_unpaid', created: 900, object: 'event', type: 'checkout.session.completed',
  data: { object: {
    id: 'cs_test_unpaid', object: 'checkout.session', mode: 'subscription', amount_total: 2900,
    currency: 'usd', customer: 'cus_test_unpaid', subscription: 'sub_test_unpaid',
    client_reference_id: MEMBER, payment_status: 'unpaid', metadata: {},
  } },
};
/* a checkout for the cancelled subscription, delivered after the cancellation (older event.created) */
const lateCheckout = {
  id: 'evt_test_late_checkout', created: 1500, object: 'event', type: 'checkout.session.completed',
  data: { object: {
    id: 'cs_test_org_late', object: 'checkout.session', mode: 'subscription', amount_total: 2900,
    currency: 'usd', customer: 'cus_test_1', subscription: 'sub_test_1',
    client_reference_id: MEMBER, payment_status: 'paid', metadata: {},
  } },
};

/* ---------------- one member holding two plans ---------------- */
const session = (o) => ({ object: 'checkout.session', currency: 'usd', payment_status: 'paid', customer: 'cus_multi', client_reference_id: MEMBER, metadata: {}, ...o });
const multiOrg = {
  id: 'evt_multi_org', created: 4000, object: 'event', type: 'checkout.session.completed',
  data: { object: session({ id: 'cs_multi_org', mode: 'subscription', amount_total: 2900, subscription: 'sub_multi_org' }) },
};
const multiPro = {
  id: 'evt_multi_pro', created: 4100, object: 'event', type: 'checkout.session.completed',
  data: { object: session({ id: 'cs_multi_pro', mode: 'subscription', amount_total: 600, subscription: 'sub_multi_pro' }) },
};
const multiFeatured = {
  id: 'evt_multi_featured', created: 4200, object: 'event', type: 'checkout.session.completed',
  data: { object: session({ id: 'cs_multi_featured', mode: 'payment', amount_total: 2000,
    metadata: { tier: 'featured-event', event_id: 'ev-open' } }) },
};
/* Stripe gave up retrying that plan: unpaid closes it at once, unlike a past_due retry */
const unpaidPro = {
  id: 'evt_multi_unpaid_pro', created: 4300, object: 'event', type: 'customer.subscription.updated',
  data: { object: { id: 'sub_multi_pro', object: 'subscription', customer: 'cus_multi', status: 'unpaid', metadata: {} } },
};
const proAgain = {
  id: 'evt_multi_pro_2', created: 4400, object: 'event', type: 'checkout.session.completed',
  data: { object: session({ id: 'cs_multi_pro_2', mode: 'subscription', amount_total: 600, subscription: 'sub_multi_pro_2' }) },
};
/* no subscription id anywhere: only the customer, and the amount that names the plan */
const failByCustomer = {
  id: 'evt_multi_fail_customer', created: 4500, object: 'event', type: 'invoice.payment_failed',
  data: { object: { id: 'in_multi_customer', object: 'invoice', customer: 'cus_multi', amount_due: 600 } },
};
/* names no plan at all (no subscription, no amount) while the member holds two */
const ambiguousInvoice = {
  id: 'evt_multi_ambiguous', created: 4650, object: 'event', type: 'invoice.payment_failed',
  data: { object: { id: 'in_multi_ambiguous', object: 'invoice', customer: 'cus_multi' } },
};
const proThird = {
  id: 'evt_multi_pro_3', created: 4600, object: 'event', type: 'checkout.session.completed',
  data: { object: session({ id: 'cs_multi_pro_3', mode: 'subscription', amount_total: 600, subscription: 'sub_multi_pro_3' }) },
};
const delPro = {
  id: 'evt_multi_del_pro', created: 4700, object: 'event', type: 'customer.subscription.deleted',
  data: { object: { id: 'sub_multi_pro_3', object: 'subscription', customer: 'cus_multi', status: 'canceled', metadata: {} } },
};
/* an activation for the same subscription, created before the cancellation, delivered after it */
const latePro = {
  id: 'evt_multi_late_pro', created: 4650, object: 'event', type: 'checkout.session.completed',
  data: { object: session({ id: 'cs_multi_pro_3', mode: 'subscription', amount_total: 600, subscription: 'sub_multi_pro_3' }) },
};
const proConcurrent = {
  id: 'evt_multi_pro_4', created: 4800, object: 'event', type: 'checkout.session.completed',
  data: { object: session({ id: 'cs_multi_pro_4', mode: 'subscription', amount_total: 600, subscription: 'sub_multi_pro_4' }) },
};
/* a payment for a member row that does not exist: the same input fails identically forever */
const permanentEvent = {
  id: 'evt_test_permanent', created: 5000, object: 'event', type: 'checkout.session.completed',
  data: { object: { id: 'cs_test_permanent', object: 'checkout.session', mode: 'subscription',
    amount_total: 2900, currency: 'usd', customer: 'cus_test_permanent', subscription: 'sub_test_permanent',
    client_reference_id: 'ffffffff-0000-4000-8000-00000000dead', payment_status: 'paid', metadata: {} } },
};

/* ---------------- the gated page ---------------- */
function stubWindow(w, client) {
  w.supabase = { createClient: () => client };
  w.fetch = async u => {
    if (String(u).includes('data/checkout.json')) {
      return { ok: true, json: async () => ({ 'vendor-pro': 'https://buy.stripe.com/test1', 'organizer-plus': 'https://buy.stripe.com/test2' }) };
    }
    return { ok: true, json: async () => ({}), text: async () => '' };
  };
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  w.scrollTo = () => {};
  w.alert = () => {};
  w.confirm = () => true;
  w.prompt = () => null;
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.Element.prototype.scrollIntoView = function () {};
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async () => {} }, configurable: true });
}
function fakeClient(uid) {
  const chain = () => {
    const o = {
      select() { return o; }, eq() { return o; }, in() { return o; }, is() { return o; },
      order() { return o; }, limit() { return o; },
      maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      single() { return Promise.resolve({ data: null, error: null }); },
      then(fn) { return Promise.resolve({ data: [], error: null }).then(fn); },
    };
    return o;
  };
  return {
    from: () => chain(),
    rpc: async name => {
      if (name === 'my_tiers') {
        const r = await get('/rest/v1/rpc/my_tiers', { 'x-jve-uid': uid });
        return { data: r.body || [], error: null };
      }
      if (name === 'get_site') {
        const r = await get('/rest/v1/rpc/get_site');
        return { data: r.body, error: null };
      }
      if (name === 'my_plan') {
        const t = await tiersOf(uid);
        return { data: { vendor_pro: t.indexOf('vendor-pro') >= 0, organizer_plus: t.indexOf('organizer-plus') >= 0 }, error: null };
      }
      return { data: null, error: null };
    },
    auth: {
      getSession: async () => ({ data: { session: { user: { id: uid, email: MEMBER_EMAIL } } }, error: null }),
      getUser: async () => ({ data: { user: { id: uid, email: MEMBER_EMAIL } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signOut: async () => ({ error: null }),
    },
  };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(doc, fn, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (fn(doc)) return true; } catch (_) {}
    await sleep(60);
  }
  return false;
}
const text = doc => doc.body.textContent.replace(/\s+/g, ' ');

async function renderDesk(uid) {
  let html = fs.readFileSync(path.join(ROOT, 'desk.html'), 'utf8')
    .replace('<script src="vendor/supabase-2.118.0.js"></script>', '<!-- supabase stubbed for the check -->');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push('jsdomError: ' + e.message));
  vc.on('error', (...a) => errors.push('console.error: ' + a.map(String).join(' ')));
  const dom = new JSDOM(html, {
    url: BASE + '/desk.html',
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse: w => stubWindow(w, fakeClient(uid)),
  });
  await waitFor(dom.window.document, d => /Organizer desk/i.test(text(d)));
  await sleep(700);            /* desk.js gate() + its empty-state load */
  return { dom, doc: dom.window.document, errors };
}

/* ---------------- retry safety, in-process ----------------
   A crash between "the plan was written" and "the event was marked done" is the one retry hazard the
   route cannot show over HTTP, so the module is driven directly against a real Postgres (PGlite) whose
   first attempt fails exactly there — after the money's worth of work has landed. */
async function retryChecks() {
  const local = await freshDb();
  await local.exec(SEED);
  const opts = { asRoot: () => asRoot(local) };
  let broke = false;
  const flaky = {
    query(sql, params) {
      /* finish() writes the done marker as $2; failing only on that one leaves the earlier writes committed */
      if (!broke && /update public\.stripe_events/.test(sql) && params && params[1] === 'done') {
        broke = true;
        return Promise.reject(new Error('connection reset after the plan was written'));
      }
      return local.query(sql, params);
    },
  };
  const membershipRows = async () => (await local.query(
    `select count(*)::int as n from public.memberships where user_id = $1 and tier = 'organizer-plus'`, [MEMBER])).rows[0].n;
  try {
    const err = await FULFILL.handleEvent(flaky, checkoutOrg, opts).then(() => null, e => e);
    check('a delivery that crashes mid-way reports the error (so the host answers 500 and Stripe retries)',
      !!err && /connection reset/.test(err.message), err && err.message);
    const row1 = (await local.query(`select status, attempts, last_error from public.stripe_events where event_id = $1`, [checkoutOrg.id])).rows[0];
    check('the failed delivery is kept as failed with its error instead of being forgotten',
      !!row1 && row1.status === 'failed' && row1.attempts === 1 && /connection reset/.test(row1.last_error || ''), JSON.stringify(row1));
    check('the write that had already landed before the crash is still there', (await membershipRows()) === 1, String(await membershipRows()));

    /* Stripe retrying the same event id must run again, and must not write anything twice */
    const retry = await FULFILL.handleEvent(flaky, checkoutOrg, opts);
    check('the retry of that event is applied, not dropped as a duplicate', retry.status === 'processed' && retry.membership === 'updated', JSON.stringify(retry));
    const row2 = (await local.query(`select status, attempts from public.stripe_events where event_id = $1`, [checkoutOrg.id])).rows[0];
    check('the retry is recorded done with a second attempt', !!row2 && row2.status === 'done' && row2.attempts === 2, JSON.stringify(row2));
    check('the retry did not add a second membership row', (await membershipRows()) === 1, String(await membershipRows()));
    const third = await FULFILL.handleEvent(flaky, checkoutOrg, opts);
    check('a third delivery after the work is done is a duplicate', third.status === 'duplicate', JSON.stringify(third));

    /* a placement is keyed by its checkout session, so even a second event cannot buy it twice */
    await FULFILL.handleEvent(flaky, checkoutFeatured, opts);
    await FULFILL.handleEvent(flaky, Object.assign({}, featuredAsync, { id: 'evt_retry_featured_async' }), opts);
    const paid = await FULFILL.readPaid(local);
    check('a retried placement checkout yields exactly one window',
      (paid.doc.featured_events || []).filter(e => e && e.user_id === MEMBER).length === 1, JSON.stringify(paid.doc.featured_events));

    /* two different checkouts landing at the same moment: the versioned document write keeps both */
    const beforeConc = (paid.doc.featured_events || []).filter(e => e && e.user_id === MEMBER).length;
    const concurrentEvent = n => Object.assign({}, checkoutFeatured, {
      id: 'evt_conc_' + n, created: 300 + n,
      data: { object: Object.assign({}, checkoutFeatured.data.object, { id: 'cs_conc_' + n }) },
    });
    await Promise.all([
      FULFILL.handleEvent(local, concurrentEvent(1), opts),
      FULFILL.handleEvent(local, concurrentEvent(2), opts),
    ]);
    const concurrentDoc = (await FULFILL.readPaid(local)).doc;
    const concurrentWindows = (concurrentDoc.featured_events || []).filter(e => e && e.user_id === MEMBER);
    check('two placements bought at the same moment are both kept',
      concurrentWindows.length === beforeConc + 2, JSON.stringify(concurrentWindows.map(e => e.stripe_session_id)));

    /* a transient failure that never clears is capped, then put down instead of looping for days */
    const cappedEvent = concurrentEvent(9);
    const alwaysTransient = {
      query(sql, params) {
        if (/update public\.stripe_events/.test(sql) && params && params[1] === 'done') {
          return Promise.reject(Object.assign(new Error('connection terminated unexpectedly'), { code: '57P01' }));
        }
        return local.query(sql, params);
      },
    };
    const threw = [];
    for (let i = 1; i < FULFILL.MAX_ATTEMPTS; i++) {
      const r = await FULFILL.handleEvent(alwaysTransient, cappedEvent, opts).then(x => x, e => e);
      threw.push(r instanceof Error);
    }
    check('a transient failure keeps retrying (each attempt answers with the error)',
      threw.length > 0 && threw.every(Boolean), JSON.stringify(threw));
    const capped = await FULFILL.handleEvent(alwaysTransient, cappedEvent, opts);
    check('after a bounded number of attempts it is stopped instead of retried forever',
      capped.status === 'dead', JSON.stringify(capped));
    const cappedRow = (await local.query(
      `select status, attempts, failure_kind from public.stripe_events where event_id = $1`, [cappedEvent.id])).rows[0];
    check('the exhausted event is recorded dead with its attempt count and kind',
      !!cappedRow && cappedRow.status === 'dead' && Number(cappedRow.attempts) === FULFILL.MAX_ATTEMPTS &&
      cappedRow.failure_kind === 'transient', JSON.stringify(cappedRow));
    const afterDead = await FULFILL.handleEvent(alwaysTransient, cappedEvent, opts);
    check('a delivery after that is a duplicate, so nothing runs forever',
      afterDead.status === 'duplicate', JSON.stringify(afterDead));
  } finally {
    await local.close();
  }
}

/* ---------------- the account page, with an exact membership state ---------------- */
function accountClient(uid, memberships) {
  const chain = table => {
    const o = {
      select() { return o; }, eq() { return o; }, in() { return o; }, is() { return o; }, not() { return o; },
      or() { return o; }, order() { return o; }, range() { return o; }, limit() { return o; },
      insert() { return o; }, update() { return o; }, upsert() { return o; }, delete() { return o; },
      maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      single() { return Promise.resolve({ data: null, error: null }); },
      then(fn, rej) {
        return Promise.resolve({ data: table === 'memberships' ? memberships : [], error: null }).then(fn, rej);
      },
    };
    return o;
  };
  const today = new Date().toISOString().slice(0, 10);
  return {
    from: table => chain(table),
    rpc: async name => ({
      data: name === 'my_tiers'
        ? memberships.filter(m => m.status === 'active' && (!m.until || m.until >= today)).map(m => m.tier)
        : name === 'get_site'
          ? { access: 'full', events: { events: [] }, paid: [], profiles: [], pages: {} }
          : null,
      error: null,
    }),
    functions: { invoke: async () => ({ data: null, error: null }) },
    channel: () => ({ on() { return this; }, subscribe() { return this; }, unsubscribe() {} }),
    auth: {
      getSession: async () => ({ data: { session: { user: { id: uid, email: 'account@test.dev' } } }, error: null }),
      getUser: async () => ({ data: { user: { id: uid, email: 'account@test.dev' } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signOut: async () => ({ error: null }),
    },
  };
}
async function renderAccount(uid, memberships) {
  /* only the login and the account script: the other cards on the page have their own suites and would
     only add noise (and their own network calls) to a check about the plan card */
  const html = fs.readFileSync(path.join(ROOT, 'account.html'), 'utf8')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace('</body>', '<script src="auth.js?acct-test"></script><script src="account.js?acct-test"></script></body>');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Could not parse CSS|Not implemented/.test(e.message)) errors.push('jsdomError: ' + e.message.slice(0, 140)); });
  const dom = new JSDOM(html, {
    url: BASE + '/account.html', runScripts: 'dangerously', resources: 'usable',
    pretendToBeVisual: true, virtualConsole: vc,
    beforeParse: w => { w.JVE_SB = { url: BASE, key: 'local-check' }; stubWindow(w, accountClient(uid, memberships)); },
  });
  await waitFor(dom.window.document, d => (d.getElementById('planPills') || {}).textContent, 15000);
  await sleep(400);
  return { dom, doc: dom.window.document, errors };
}

/* ---------------- grace: who may be put on a deadline, and what clears it ----------------
   In-process against a real Postgres: the comp case needs a row no checkout can create, and the
   account page reads the rows before any repair pass runs. */
async function graceChecks() {
  const local = await freshDb();
  await local.exec(SEED);
  const opts = { asRoot: () => asRoot(local) };
  const asDay = v => (!v ? null : v instanceof Date
    ? new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
    : String(v).slice(0, 10));
  const rowOf = async uid => {
    const r = (await local.query(
      `select tier, status, "until", starts_on, stripe_subscription_id, past_due_since
         from public.memberships where user_id = $1 and tier = 'vendor-pro' order by id desc limit 1`,
      [uid])).rows[0];
    return r && Object.assign({}, r, {
      until: asDay(r.until), starts_on: asDay(r.starts_on), past_due_since: asDay(r.past_due_since)
    });
  };
  const rowsFor = async uid => (await local.query(
    `select tier, status, "until", starts_on, stripe_subscription_id, past_due_since
       from public.memberships where user_id = $1 order by id`, [uid])).rows.map(m => Object.assign({}, m, {
      until: asDay(m.until), starts_on: asDay(m.starts_on), past_due_since: asDay(m.past_due_since)
    }));

  /* a manual grant: the seed's Vendor Pro row carries no Stripe subscription, so no charge can fail it */
  const COMP = IDS.pro;
  await local.query(`update public.memberships set "until" = null where user_id = $1 and tier = 'vendor-pro'`, [COMP]);
  await local.query(`insert into public.stripe_customers (customer_id, user_id) values ('cus_comp', $1)`, [COMP]);
  const compFailed = await FULFILL.handleEvent(local, {
    id: 'evt_comp_placement_failed', created: 100, object: 'event', type: 'invoice.payment_failed',
    data: { object: { id: 'in_comp', object: 'invoice', customer: 'cus_comp', amount_due: 2000 } }
  }, opts);
  const compRow = await rowOf(COMP);
  check('a failed non-subscription invoice leaves a comped plan active, with no deadline and no grace marker',
    !!compRow && compRow.status === 'active' && !compRow.past_due_since && !compRow.until,
    JSON.stringify({ result: compFailed, row: compRow }));
  const compPage = await renderAccount(COMP, await rowsFor(COMP));
  const compPills = (compPage.doc.getElementById('planPills') || {}).textContent || '';
  const compNote = (compPage.doc.getElementById('planNote') || {}).textContent || '';
  check('the comped member’s account page shows the plan with no retry notice and no expiry',
    /vendor-pro|Vendor Pro/i.test(compPills) && !/payment retrying|until/i.test(compPills) &&
    !/payment retrying/i.test(compNote),
    JSON.stringify({ pills: compPills, note: compNote, errors: compPage.errors }));
  compPage.dom.window.close();

  /* a recovery: the failing card is charged, and the account page must stop saying "payment retrying" */
  const RECOVER = IDS.vendorA;
  await FULFILL.handleEvent(local, {
    id: 'evt_recover_checkout', created: 200, object: 'event', type: 'checkout.session.completed',
    data: { object: {
      id: 'cs_recover', object: 'checkout.session', mode: 'subscription', amount_total: 600, currency: 'usd',
      customer: 'cus_recover', subscription: 'sub_recover', client_reference_id: RECOVER,
      payment_status: 'paid', metadata: {}
    } }
  }, opts);
  await FULFILL.handleEvent(local, {
    id: 'evt_recover_failed', created: 300, object: 'event', type: 'invoice.payment_failed',
    data: { object: { id: 'in_recover', object: 'invoice', customer: 'cus_recover', subscription: 'sub_recover' } }
  }, opts);
  const inGrace = await rowOf(RECOVER);
  check('the failure puts the subscription’s plan in grace, which the account page reports',
    !!inGrace && !!inGrace.past_due_since && inGrace.status === 'active',
    JSON.stringify(inGrace));
  const gracePage = await renderAccount(RECOVER, await rowsFor(RECOVER));
  check('the account page says the payment is being retried while grace is open',
    /payment retrying/i.test((gracePage.doc.getElementById('planPills') || {}).textContent || ''),
    JSON.stringify({ pills: (gracePage.doc.getElementById('planPills') || {}).textContent, errors: gracePage.errors }));
  gracePage.dom.window.close();

  await FULFILL.handleEvent(local, {
    id: 'evt_recover_paid', created: 400, object: 'event', type: 'invoice.payment_succeeded',
    data: { object: {
      id: 'in_recover', object: 'invoice', customer: 'cus_recover', subscription: 'sub_recover',
      status: 'paid', amount_paid: 600, amount_due: 600
    } }
  }, opts);
  const recovered = await rowOf(RECOVER);
  check('a successful payment clears the grace marker and its deadline at once',
    !!recovered && recovered.status === 'active' && !recovered.past_due_since && !recovered.until,
    JSON.stringify(recovered));
  const recoveredPage = await renderAccount(RECOVER, await rowsFor(RECOVER));
  const recPills = (recoveredPage.doc.getElementById('planPills') || {}).textContent || '';
  const recNote = (recoveredPage.doc.getElementById('planNote') || {}).textContent || '';
  check('the account page goes back to a normal active plan, with no retry notice',
    /vendor-pro|Vendor Pro/i.test(recPills) && /renews monthly/i.test(recPills) &&
    !/payment retrying/i.test(recPills) && !/payment retrying/i.test(recNote),
    JSON.stringify({ pills: recPills, note: recNote, row: recovered, errors: recoveredPage.errors }));
  recoveredPage.dom.window.close();

  await local.close();
}

/* ---------------- boot the harness server ---------------- */
let server;
function boot() {
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, ['live_server.cjs'], {
      cwd: __dirname,
      env: Object.assign({}, process.env, { PORT: String(PORT), STRIPE_WEBHOOK_SECRET: SECRET }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const done = () => resolve(log);
    server.stdout.on('data', d => {
      log += d.toString();
      if (/live site on/.test(log)) done();
    });
    server.stderr.on('data', d => { log += d.toString(); });
    server.on('exit', code => { if (!/live site on/.test(log)) reject(new Error('server exited ' + code + ': ' + log)); });
    setTimeout(() => reject(new Error('server did not start: ' + log)), 30000);
  });
}

(async () => {
  try {
    await boot();
    console.log('webhook harness on', BASE);

    /* 0. money that has not settled does not open the plan */
    const settled = await deliver(unpaidCheckout);
    check('an unsettled checkout is accepted but does not activate the plan',
      settled.status === 200 && settled.body && settled.body.status === 'ignored' && /not settled/.test(settled.body.reason || ''),
      settled.status + ' ' + JSON.stringify(settled.body));
    check('the unsettled checkout leaves the member on Starter', (await tiersOf(MEMBER)).length === 0, JSON.stringify(await tiersOf(MEMBER)));

    /* 1. a signed checkout activates the purchased plan */
    const before = await stateOf(MEMBER);
    check('the member starts on Starter (no plan rows)', (before.memberships || []).length === 0, JSON.stringify(before.memberships));
    const act = await deliver(checkoutOrg);
    check('signed checkout is accepted', act.status === 200 && act.body && act.body.received === true, act.status + ' ' + JSON.stringify(act.body));
    check('checkout resolves the plan without any metadata (amount 2900 -> organizer-plus)',
      act.body && act.body.tier === 'organizer-plus', JSON.stringify(act.body));
    const afterAct = await tiersOf(MEMBER);
    check('the plan gate now reads Organizer Plus for the payer', afterAct.indexOf('organizer-plus') >= 0, JSON.stringify(afterAct));
    const stateAct = await stateOf(MEMBER);
    const mem = (stateAct.memberships || []).find(m => m.tier === 'organizer-plus');
    check('the membership row is active and tied to the Stripe subscription',
      !!mem && mem.status === 'active' && mem.stripe_subscription_id === 'sub_test_1', JSON.stringify(stateAct.memberships));

    /* 2. duplicate delivery is a no-op */
    const seenBefore = stateAct.events_seen;
    const dup = await deliver(checkoutOrg);
    const stateDup = await stateOf(MEMBER);
    check('a duplicate delivery answers 200 and says so', dup.status === 200 && dup.body && dup.body.duplicate === true, dup.status + ' ' + JSON.stringify(dup.body));
    check('a duplicate delivery changes no state (same rows, same event count)',
      stateDup.events_seen === seenBefore && (stateDup.memberships || []).length === (stateAct.memberships || []).length,
      JSON.stringify({ before: stateAct.events_seen, after: stateDup.events_seen }));

    /* 3. a paid placement from a one-off checkout lands where paid.js reads it */
    const place = await deliver(checkoutFeatured);
    const statePlace = await stateOf(MEMBER);
    const featured = ((statePlace.paid && statePlace.paid.featured_events) || []);
    check('a one-off placement checkout is accepted', place.status === 200 && place.body && place.body.tier === 'featured-event', place.status + ' ' + JSON.stringify(place.body));
    check('the placement window is written for that member', featured.some(e => e.user_id === MEMBER && e.event_id === 'ev-open' && e.until >= e.from),
      JSON.stringify(featured));
    check('get_site now serves the placement to the pages', (await get('/rest/v1/rpc/get_site')).body.paid.featured_events.length === 1);

    /* 3b. the same purchase seen twice does not buy the window twice */
    const again = await deliver(featuredAsync);
    const stateAgain = await stateOf(MEMBER);
    check('a second event for the same checkout session is accepted', again.status === 200 && again.body && again.body.received === true, again.status + ' ' + JSON.stringify(again.body));
    const mineFeatured = ((stateAgain.paid && stateAgain.paid.featured_events) || []).filter(e => e && e.user_id === MEMBER);
    check('the placement is not bought twice by that second event',
      mineFeatured.length === 1 && again.body.placement && again.body.placement.reused === true,
      JSON.stringify({ count: mineFeatured.length, placement: again.body.placement }));

    /* 4. the gated page becomes reachable for the activated account */
    {
      const { dom, doc, errors } = await renderDesk(MEMBER);
      const t = text(doc);
      console.log('\n--- desk.html for the activated account ---');
      console.log(t.match(/Organizer desk.{0,120}/)?.[0] || t.slice(0, 120));
      check('the organizer desk paints for the paying member', /New program|No program yet|Programs open/.test(t), t.slice(0, 300));
      check('the Organizer Plus paywall is gone', !/Unlock the desk/.test(t));
      check('the page has no console errors while activated', errors.length === 0, errors.join(' | '));
      dom.window.close();
    }

    /* 5. a bad signature is rejected and changes nothing */
    const beforeBad = await stateOf(MEMBER);
    const bad = await deliver(badSignatureEvent, { secret: SECRET + '_wrong' });
    const afterBad = await stateOf(MEMBER);
    check('a bad signature is rejected with 400', bad.status === 400, bad.status + ' ' + JSON.stringify(bad.body));
    check('a bad signature changes no state', JSON.stringify(beforeBad) === JSON.stringify(afterBad));
    const missing = await post('/stripe/webhook', JSON.stringify(badSignatureEvent), {});
    check('a missing signature is rejected with 400', missing.status === 400, missing.status + ' ' + JSON.stringify(missing.body));
    const staleHeader = sign(JSON.stringify(badSignatureEvent), SECRET, Math.floor(Date.now() / 1000) - 4000);
    const stale = await deliver(badSignatureEvent, { header: staleHeader });
    check('a replayed old timestamp is rejected with 400', stale.status === 400, stale.status + ' ' + JSON.stringify(stale.body));

    /* 6. cancellation demotes the cancelled plan — and only what that plan owns */
    const cancel = await deliver(cancelSub);
    const afterCancel = await stateOf(MEMBER);
    check('the cancellation event is accepted', cancel.status === 200 && cancel.body && cancel.body.received === true, cancel.status + ' ' + JSON.stringify(cancel.body));
    check('cancellation demotes the account back to Starter', cancel.body.demoted >= 1, JSON.stringify(cancel.body));
    check('the plan gate no longer reads any paid tier', (await tiersOf(MEMBER)).length === 0);
    /* corrected from the old "every placement is cleared": a spot bought on its own is not the plan's */
    check('the cancelled plan clears no placement it does not own',
      placementCount(afterCancel, MEMBER, 'featured-event') === 1 && placementCount(afterCancel, MEMBER, 'vendor-pro') === 0,
      JSON.stringify(afterCancel.paid));
    const dupCancel = await deliver(cancelSub);
    check('a duplicate cancellation is a no-op', dupCancel.body && dupCancel.body.duplicate === true, JSON.stringify(dupCancel.body));
    {
      const { dom, doc, errors } = await renderDesk(MEMBER);
      const t = text(doc);
      console.log('\n--- desk.html after cancellation ---');
      console.log(t.match(/Organizer desk.{0,160}/)?.[0] || t.slice(0, 160));
      check('the gated page is locked again after cancellation', /Unlock the desk/.test(t), t.slice(0, 300));
      check('the desk itself is not reachable after cancellation', !/New program|No program yet|Programs open/.test(t));
      check('the page has no console errors while locked', errors.length === 0, errors.join(' | '));
      dom.window.close();
    }

    /* 6b. an older event that arrives late cannot revive the cancelled plan */
    const late = await deliver(lateCheckout);
    const afterLate = await stateOf(MEMBER);
    check('a late (older) event is answered 200 and marked stale', late.status === 200 && late.body && late.body.stale === true, late.status + ' ' + JSON.stringify(late.body));
    check('the stale event does not reactivate the cancelled plan', (await tiersOf(MEMBER)).length === 0, JSON.stringify(await tiersOf(MEMBER)));
    check('the stale event is recorded, not silently dropped',
      (afterLate.events || []).some(e => e.event_id === 'evt_test_late_checkout' && e.status === 'stale'), JSON.stringify(afterLate.events));

    /* 7. a failed renewal keeps the plan through the grace window --------------------------------- */
    const pro = await deliver(checkoutPro);
    check('a second plan checkout activates Vendor Pro', pro.status === 200 && (await tiersOf(MEMBER)).indexOf('vendor-pro') >= 0, JSON.stringify(pro.body));
    const failed = await deliver(paymentFailed);
    check('a failed invoice opens a grace window instead of closing the plan',
      failed.status === 200 && failed.body.grace === true &&
      failed.body.grace_until === plusDays(FULFILL.PAYMENT_GRACE_DAYS) && !failed.body.demoted &&
      (failed.body.tiers || []).join(',') === 'vendor-pro', JSON.stringify(failed.body));
    check('the plan still gates while the card is being retried',
      (await tiersOf(MEMBER)).indexOf('vendor-pro') >= 0, JSON.stringify(await tiersOf(MEMBER)));
    const failedAgain = await deliver(Object.assign({}, paymentFailed,
      { id: 'evt_test_payment_failed_retry', created: 3510 }));
    check('a Stripe retry of the same charge does not extend the window',
      !!failedAgain.body && failedAgain.body.grace_until === failed.body.grace_until,
      JSON.stringify(failedAgain.body));
    const proCancelled = {
      id: 'evt_test_pro_deleted', created: 3600, object: 'event', type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_test_2', object: 'subscription', customer: 'cus_test_1', status: 'canceled', metadata: {} } }
    };
    const proGone = await deliver(proCancelled);
    check('a cancellation inside the grace window closes the plan at once',
      proGone.status === 200 && proGone.body.demoted === 1 && (await tiersOf(MEMBER)).length === 0,
      JSON.stringify({ body: proGone.body, tiers: await tiersOf(MEMBER) }));

    /* 8. one member, two plans: a failure on one must not close the other */
    const featuredBefore = placementCount(await stateOf(MEMBER), MEMBER, 'featured-event');
    await deliver(multiOrg);
    await deliver(multiPro);
    await deliver(multiFeatured);
    let multi = await stateOf(MEMBER);
    const featuredLive = placementCount(multi, MEMBER, 'featured-event');
    check('the member now holds two active plans',
      (await tiersOf(MEMBER)).sort().join(',') === 'organizer-plus,vendor-pro', JSON.stringify(await tiersOf(MEMBER)));
    check('the plan window and the separately bought placement both exist',
      placementCount(multi, MEMBER, 'vendor-pro') === 1 && featuredLive === featuredBefore + 1,
      JSON.stringify({ vendor_pro: placementCount(multi, MEMBER, 'vendor-pro'), featured: featuredLive, before: featuredBefore }));

    const failedA = await deliver(unpaidPro);
    const afterFailA = await stateOf(MEMBER);
    check('an unpaid subscription closes exactly the subscription the event names',
      failedA.body && failedA.body.demoted === 1 && (failedA.body.tiers || []).join(',') === 'vendor-pro',
      JSON.stringify(failedA.body));
    check('the other plan stays active and gated',
      (await tiersOf(MEMBER)).join(',') === 'organizer-plus', JSON.stringify(await tiersOf(MEMBER)));
    check('only the failed plan’s placement is cleared',
      placementCount(afterFailA, MEMBER, 'vendor-pro') === 0, JSON.stringify(afterFailA.paid));
    check('the separately bought placement survives the failed payment',
      placementCount(afterFailA, MEMBER, 'featured-event') === featuredLive, JSON.stringify(afterFailA.paid));
    check('the demoted plan keeps its history row instead of disappearing',
      planRows(afterFailA, MEMBER, 'vendor-pro').length === 1 && planRows(afterFailA, MEMBER, 'vendor-pro').every(m => m.status === 'expired'),
      JSON.stringify(planRows(afterFailA, MEMBER, 'vendor-pro')));
    {
      const { dom, doc, errors } = await renderDesk(MEMBER);
      const t = text(doc);
      check('the surviving plan still opens the desk',
        /New program|No program yet|Programs open/.test(t) && !/Unlock the desk/.test(t), t.slice(0, 260));
      check('the page has no console errors after a scoped demotion', errors.length === 0, errors.join(' | '));
      dom.window.close();
    }

    await deliver(proAgain);
    check('the failed plan can be bought again', (await tiersOf(MEMBER)).indexOf('vendor-pro') >= 0);

    /* the same failure with no subscription id anywhere: only the customer and the amount */
    const byCustomer = await deliver(failByCustomer);
    const afterCustomer = await stateOf(MEMBER);
    check('a customer-only invoice still finds the right plan and opens its grace window',
      byCustomer.body && byCustomer.body.grace === true && (byCustomer.body.tiers || []).join(',') === 'vendor-pro',
      JSON.stringify(byCustomer.body));
    check('the customer-only failure leaves both plans live',
      (await tiersOf(MEMBER)).sort().join(',') === 'organizer-plus,vendor-pro',
      JSON.stringify(await tiersOf(MEMBER)));
    check('a plan in grace keeps its own placement while the charge is retried',
      placementCount(afterCustomer, MEMBER, 'vendor-pro') === 1, JSON.stringify(afterCustomer.paid));
    check('the customer-only failure leaves the separately bought placement alone',
      placementCount(afterCustomer, MEMBER, 'featured-event') === featuredLive, JSON.stringify(afterCustomer.paid));

    /* customer.subscription.deleted behaves identically */
    await deliver(proThird);
    check('Vendor Pro is active again before the cancellation', (await tiersOf(MEMBER)).indexOf('vendor-pro') >= 0);

    /* an event that names no plan while two are live must not guess */
    const ambiguous = await deliver(ambiguousInvoice);
    const afterAmbiguous = await stateOf(MEMBER);
    check('an event naming no plan is reported as ambiguous instead of demoting both',
      ambiguous.status === 200 && ambiguous.body && ambiguous.body.status === 'ignored' && /several plans/.test(ambiguous.body.reason || ''),
      JSON.stringify(ambiguous.body));
    check('both plans are untouched by the ambiguous event',
      (await tiersOf(MEMBER)).sort().join(',') === 'organizer-plus,vendor-pro', JSON.stringify(await tiersOf(MEMBER)));
    check('the ambiguous event clears no placement',
      placementCount(afterAmbiguous, MEMBER, 'vendor-pro') === 1 &&
      placementCount(afterAmbiguous, MEMBER, 'featured-event') === featuredLive,
      JSON.stringify(afterAmbiguous.paid));
    const deleted = await deliver(delPro);
    const afterDeleted = await stateOf(MEMBER);
    check('subscription.deleted demotes only that subscription',
      deleted.body && deleted.body.demoted === 1 && (deleted.body.tiers || []).join(',') === 'vendor-pro', JSON.stringify(deleted.body));
    check('the untouched plan is still active and gated after the cancellation',
      (await tiersOf(MEMBER)).join(',') === 'organizer-plus', JSON.stringify(await tiersOf(MEMBER)));
    check('the cancelled plan’s placement is cleared',
      placementCount(afterDeleted, MEMBER, 'vendor-pro') === 0, JSON.stringify(afterDeleted.paid));
    check('the separately bought placement survives the cancellation',
      placementCount(afterDeleted, MEMBER, 'featured-event') === featuredLive, JSON.stringify(afterDeleted.paid));

    /* duplicate + late-arriving deliveries leave the scoped result exactly as it was */
    const dupDeleted = await deliver(delPro);
    const afterDupDeleted = await stateOf(MEMBER);
    check('a duplicate cancellation is still a no-op', dupDeleted.body && dupDeleted.body.duplicate === true, JSON.stringify(dupDeleted.body));
    check('the duplicate changes nothing (other plan active, windows intact)',
      (await tiersOf(MEMBER)).join(',') === 'organizer-plus' &&
      placementCount(afterDupDeleted, MEMBER, 'featured-event') === featuredLive &&
      planRows(afterDupDeleted, MEMBER, 'vendor-pro').length === 1,
      JSON.stringify({ tiers: await tiersOf(MEMBER), paid: afterDupDeleted.paid }));
    const lateProDelivery = await deliver(latePro);
    check('a late activation for the cancelled subscription is stale, not a revival',
      lateProDelivery.body && lateProDelivery.body.stale === true, JSON.stringify(lateProDelivery.body));
    check('the late delivery leaves the cancelled plan closed and the other plan active',
      (await tiersOf(MEMBER)).join(',') === 'organizer-plus', JSON.stringify(await tiersOf(MEMBER)));

    /* concurrent duplicate deliveries */
    const [c1, c2] = await Promise.all([deliver(proConcurrent), deliver(proConcurrent)]);
    const afterConcurrent = await stateOf(MEMBER);
    check('a concurrent duplicate delivery is answered on both connections',
      c1.status === 200 && c2.status === 200, c1.status + '/' + c2.status + ' ' + JSON.stringify([c1.body, c2.body]));
    check('concurrent duplicates leave exactly one membership row for the plan',
      planRows(afterConcurrent, MEMBER, 'vendor-pro').length === 1, JSON.stringify(planRows(afterConcurrent, MEMBER, 'vendor-pro')));
    check('concurrent duplicates leave exactly one window for the checkout session',
      ((afterConcurrent.paid && afterConcurrent.paid.vendor_pro) || [])
        .filter(e => e && e.stripe_session_id === 'cs_multi_pro_4').length === 1,
      JSON.stringify((afterConcurrent.paid && afterConcurrent.paid.vendor_pro) || []));

    /* 9. a delivery that can never succeed stops redelivering */
    const dead = await deliver(permanentEvent);
    const deadState = await stateOf(MEMBER);
    check('a delivery that can never succeed is answered 200 so Stripe stops retrying',
      dead.status === 200 && dead.body && dead.body.dead === true, dead.status + ' ' + JSON.stringify(dead.body));
    const deadRow = eventsIn(deadState, 'evt_test_permanent')[0];
    check('it is recorded as permanently failed after one attempt',
      !!deadRow && deadRow.status === 'dead' && deadRow.failure_kind === 'permanent' && Number(deadRow.attempts) === 1,
      JSON.stringify(deadRow));
    const deadAgain = await deliver(permanentEvent);
    check('redelivering it is a duplicate, so it no longer occupies the retry loop',
      deadAgain.status === 200 && deadAgain.body.duplicate === true, JSON.stringify(deadAgain.body));

    /* the seeded organiser was never touched by any of this */
    check('another member’s plan is untouched by the webhook', (await tiersOf(IDS.org)).indexOf('organizer-plus') >= 0);

    /* 10. a host can health-check the endpoint without an event */
    const health = await get('/stripe/webhook');
    check('GET /stripe/webhook reports the endpoint configured', health.status === 200 && health.body && health.body.configured === true, health.status + ' ' + JSON.stringify(health.body));

    /* 11. retry safety: a crash after the write, a retry, and a bounded cap */
    await retryChecks();

    /* 12. grace: a comp is never a target, and a recovered payment stops saying "payment retrying" */
    await graceChecks();
  } catch (e) {
    fail++;
    console.log('FAIL  suite crashed -> ' + (e && e.message));
  } finally {
    if (server) server.kill('SIGTERM');
    console.log(`\n${fail ? 'STRIPE WEBHOOK TEST FAILED' : 'STRIPE WEBHOOK TEST PASSED'}  (${pass} passed, ${fail} failed)`);
    process.exit(fail ? 1 : 0);
  }
})();
