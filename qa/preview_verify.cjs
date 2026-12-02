/* Signed multi-plan lifecycle against a RUNNING preview (the same server the panel shows), plus the real
   desk page in jsdom so "still gated" and "no console errors" are checked on the live origin too.
   The signing secret is read from a file so it never appears in argv or in the output.
   node preview_verify.cjs <secret-file> [port]                                   */
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { JSDOM, VirtualConsole } = require('jsdom');
const { IDS } = require('./db_setup.cjs');

const SECRET = fs.readFileSync(process.argv[2], 'utf8').trim();
const PORT = Number(process.argv[3] || 3000);
const BASE = 'http://127.0.0.1:' + PORT;
const MEMBER = IDS.vendorD;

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
        resolve({ status: res.statusCode, body, raw });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}
const get = (p, h) => call('GET', p, { headers: h });
const post = (p, body, h) => call('POST', p, { headers: h, body });
function deliver(event, opts = {}) {
  const body = JSON.stringify(event);
  const stamp = Math.floor(Date.now() / 1000);
  const mac = crypto.createHmac('sha256', SECRET).update(`${stamp}.${body}`).digest('hex');
  return post('/stripe/webhook', body, { 'stripe-signature': opts.header || `t=${stamp},v1=${mac}` });
}
const tiersOf = uid => get('/rest/v1/rpc/my_tiers', { 'x-jve-uid': uid }).then(r => r.body || []);
const stateOf = uid => get('/jve/state?uid=' + uid).then(r => r.body || {});
const placementCount = (state, uid, tier) => {
  const doc = (state && state.paid) || {};
  return Object.keys(doc).reduce((n, k) => n + (Array.isArray(doc[k])
    ? doc[k].filter(e => e && e.user_id === uid && (!tier || e.tier === tier)).length : 0), 0);
};

const session = o => ({
  object: 'checkout.session', currency: 'usd', payment_status: 'paid',
  customer: 'cus_preview', client_reference_id: MEMBER, metadata: {}, ...o,
});
const events = {
  org: { id: 'evt_preview_org', created: 6000, type: 'checkout.session.completed',
    data: { object: session({ id: 'cs_preview_org', mode: 'subscription', amount_total: 2900, subscription: 'sub_preview_org' }) } },
  pro: { id: 'evt_preview_pro', created: 6100, type: 'checkout.session.completed',
    data: { object: session({ id: 'cs_preview_pro', mode: 'subscription', amount_total: 600, subscription: 'sub_preview_pro' }) } },
  featured: { id: 'evt_preview_featured', created: 6200, type: 'checkout.session.completed',
    data: { object: session({ id: 'cs_preview_featured', mode: 'payment', amount_total: 2000,
      metadata: { tier: 'featured-event', event_id: 'ev-open' } }) } },
  unpaidPro: { id: 'evt_preview_unpaid_pro', created: 6300, type: 'customer.subscription.updated',
    data: { object: { id: 'sub_preview_pro', object: 'subscription', customer: 'cus_preview', status: 'unpaid', metadata: {} } } },
};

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
      if (name === 'my_tiers') return { data: await tiersOf(uid), error: null };
      if (name === 'get_site') return { data: (await get('/rest/v1/rpc/get_site')).body, error: null };
      if (name === 'my_plan') {
        const t = await tiersOf(uid);
        return { data: { vendor_pro: t.indexOf('vendor-pro') >= 0, organizer_plus: t.indexOf('organizer-plus') >= 0 }, error: null };
      }
      return { data: null, error: null };
    },
    auth: {
      getSession: async () => ({ data: { session: { user: { id: uid, email: 'jams@oldgrove.test' } } }, error: null }),
      getUser: async () => ({ data: { user: { id: uid, email: 'jams@oldgrove.test' } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signOut: async () => ({ error: null }),
    },
  };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const text = doc => doc.body.textContent.replace(/\s+/g, ' ');

async function renderDesk(uid) {
  const page = await get('/desk.html');
  const html = String(page.raw).replace('<script src="vendor/supabase-2.118.0.js"></script>', '<!-- supabase stubbed for the check -->');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push('jsdomError: ' + e.message));
  vc.on('error', (...a) => errors.push('console.error: ' + a.map(String).join(' ')));
  const dom = new JSDOM(html, {
    url: BASE + '/desk.html', runScripts: 'dangerously', resources: 'usable',
    pretendToBeVisual: true, virtualConsole: vc, beforeParse: w => stubWindow(w, fakeClient(uid)),
  });
  /* jsdom builds the body after the first parse pass when resources are loaded, so poll (and tolerate
     the moment where there is no body yet) exactly as qa/render.cjs does */
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    try {
      if (dom.window.document.body && /Organizer desk/i.test(text(dom.window.document))) break;
    } catch (_) {}
    await sleep(60);
  }
  await sleep(700);
  return { dom, doc: dom.window.document, errors };
}

(async () => {
  const fails = [];
  const ok = (name, cond, detail) => {
    console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '  -> ' + String(detail == null ? '' : detail).slice(0, 400)));
    if (!cond) fails.push(name);
  };
  try {
    const health = await get('/stripe/webhook');
    ok('GET /stripe/webhook answers 200 and reports configured', health.status === 200 && health.body && health.body.configured === true, health.status + ' ' + JSON.stringify(health.body));
    const unsigned = await post('/stripe/webhook', JSON.stringify({ id: 'evt_x', type: 'x' }), {});
    ok('unsigned POST answers 400 invalid signature', unsigned.status === 400 && unsigned.body && unsigned.body.error === 'invalid signature', unsigned.status + ' ' + JSON.stringify(unsigned.body));
    ok('the preview member starts on Starter', (await tiersOf(MEMBER)).length === 0, JSON.stringify(await tiersOf(MEMBER)));

    await deliver(events.org);
    await deliver(events.pro);
    await deliver(events.featured);
    const two = await stateOf(MEMBER);
    ok('signed checkouts put the member on two plans',
      (await tiersOf(MEMBER)).sort().join(',') === 'organizer-plus,vendor-pro', JSON.stringify(await tiersOf(MEMBER)));
    ok('both the plan window and the placement are served by get_site',
      placementCount(two, MEMBER, 'vendor-pro') === 1 && placementCount(two, MEMBER, 'featured-event') === 1,
      JSON.stringify({ vendor_pro: placementCount(two, MEMBER, 'vendor-pro'), featured: placementCount(two, MEMBER, 'featured-event') }));

    const stopPro = await deliver(events.unpaidPro);
    const after = await stateOf(MEMBER);
    ok('an unpaid subscription closes only Vendor Pro',
      stopPro.body && stopPro.body.demoted === 1 && (stopPro.body.tiers || []).join(',') === 'vendor-pro', JSON.stringify(stopPro.body));
    ok('Organizer Plus stays active', (await tiersOf(MEMBER)).join(',') === 'organizer-plus', JSON.stringify(await tiersOf(MEMBER)));
    ok('only the stopped plan’s placement is gone', placementCount(after, MEMBER, 'vendor-pro') === 0, JSON.stringify(after.paid));
    ok('the featured-event placement survives', placementCount(after, MEMBER, 'featured-event') === 1, JSON.stringify(after.paid));

    const { dom, doc, errors } = await renderDesk(MEMBER);
    const t = text(doc);
    console.log('\n--- desk.html on the preview after a scoped demotion ---');
    console.log(t.match(/Organizer desk.{0,140}/)?.[0] || t.slice(0, 140));
    ok('the surviving plan still opens the desk', /New program|No program yet|Programs open/.test(t) && !/Unlock the desk/.test(t), t.slice(0, 260));
    ok('the page has no console errors', errors.length === 0, errors.join(' | '));
    dom.window.close();
  } catch (e) {
    fails.push('crashed: ' + (e && e.message));
    console.log('FAIL  suite crashed -> ' + (e && e.message));
  }
  console.log(`\n${fails.length ? 'PREVIEW VERIFY FAILED' : 'PREVIEW VERIFY PASSED'}  (${fails.length} failed)`);
  process.exit(fails.length ? 1 : 0);
})();
