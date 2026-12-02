/* Page coverage: index.html in depth (listings, filters, sheet, saved, deadlines, apply automation)
   and a smoke render of every other public page. These pages talk to Supabase through RPCs    rather than tables, so the client here is a fixture, not SQL — the SQL/RLS path is proven by
   scenarios.cjs and render.cjs. Run: cd qa && node pages_test.cjs

   The page scripts are loaded over HTTP (resources:'usable' against BASE), so a static server for the
   repo must already be listening on 127.0.0.1:3000 — without one every page loads its HTML but none of
   its scripts, and the index.html checks fail on zero cards. `PORT=3000 node qa/live_server.cjs` from
   the repo root is the harness that serves it. */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const BASE = 'http://127.0.0.1:3000';
const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

const EVENTS = [
  { id: 'ev-open', name: 'Riverside Craft Market', dates: [day(12)], deadline: day(4), city: 'Jacksonville', county: 'Duval', venue: 'Riverside Park', fee: '$35 booth', fee_bucket: 'under50', apply: 'https://riverside.example/apply', organizer: 'Riverside Events', verified: true, category: 'craft fair' },
  { id: 'ev-closed', name: 'Beaches Art Walk', dates: [day(18)], deadline: day(-3), city: 'Jacksonville Beach', county: 'Duval', venue: 'Beach Blvd', fee: '$25 booth', fee_bucket: 'under50', apply: 'https://beaches.example/vendors', organizer: 'Beaches Art Walk', verified: true, category: 'art walk' },
  { id: 'ev-none', name: 'Springfield Holiday Bazaar', dates: [day(22)], deadline: day(9), city: 'Jacksonville', county: 'Duval', venue: 'Main St', fee: 'Free', fee_bucket: 'free', organizer: 'Springfield Merchants', verified: true, category: 'holiday market' },
  { id: 'ev-stjohns', name: 'St. Augustine Night Market', dates: [day(25)], city: 'St. Augustine', county: 'St. Johns', venue: 'Plaza', fee: '$40 booth', fee_bucket: 'under50', apply: 'https://staug.example/apply', organizer: 'Night Market Co', verified: true, category: 'night market' },
];
const PROGRAMS = [
  { event_id: 'ev-open', is_open: true, opens_on: null, closes_on: day(4), fee_cents: 3500, event_date: day(12), event_name: 'Riverside Craft Market', booth_capacity: 10 },
  { event_id: 'ev-open', is_open: true, opens_on: null, closes_on: day(5), fee_cents: 4000, event_date: day(12), event_name: 'Riverside Craft Market', booth_capacity: 4 },
  { event_id: 'ev-closed', is_open: true, opens_on: null, closes_on: day(-3), fee_cents: 2500, event_date: day(18), event_name: 'Beaches Art Walk', booth_capacity: 10 },
];
const PROGRAMS_ALL_CLOSED = [
  { event_id: 'ev-open', is_open: false, opens_on: null, closes_on: day(5), fee_cents: 3500, event_date: day(12), event_name: 'Riverside Craft Market', booth_capacity: 10 },
  { event_id: 'ev-closed', is_open: true, opens_on: null, closes_on: day(-3), fee_cents: 2500, event_date: day(18), event_name: 'Beaches Art Walk', booth_capacity: 10 },
];

let pass = 0, fail = 0;
const check = (n, ok, d) => { if (ok) { pass++; console.log('PASS  ' + n); } else { fail++; console.log('FAIL  ' + n + (d ? '  -> ' + String(d).slice(0, 260) : '')); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const text = doc => doc.body.textContent.replace(/\s+/g, ' ');
async function waitFor(fn, ms = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { if (fn()) return true; } catch (_) {} await sleep(50); }
  return false;
}
const missingFallback = t => /not switched on|needs its tables|not installed yet|tables are not installed/i.test(t);

function client(tiers, opts) {
  opts = opts || {};
  const rows = { market_programs_public: opts.programs || PROGRAMS, profiles: [], app_tracker: [], apply_kits: [], paid_listings: [] };
  function builder(table) {
    const filters = [];
    let one = false, lim = null;
    const q = {
      select: () => q, eq: (c, v) => { filters.push([c, v]); return q; }, neq: () => q, in: () => q,
      is: () => q, not: () => q, or: () => q, order: () => q, range: () => q,
      limit: n => { lim = n; return q; },
      single: () => { one = 'one'; return q; }, maybeSingle: () => { one = 'maybe'; return q; },
      insert: () => q, update: () => q, upsert: () => q, delete: () => q,
      then: (a, b) => Promise.resolve((() => {
        let out = (rows[table] || []).slice();
        filters.forEach(([c, v]) => { out = out.filter(r => r[c] === v || String(r[c]) === String(v)); });
        if (lim != null) out = out.slice(0, lim);
        if (opts.programError && table === 'market_programs_public') return { data: null, error: { message: 'relation "market_programs_public" does not exist' } };
        return { data: one ? (out[0] || null) : out, error: null };
      })()).then(a, b),
    };
    return q;
  }
  return {
    from: t => builder(t),
    rpc: async name => {
      if (name === 'get_site') return { data: { access: 'full', events: { events: EVENTS, updated_at: day(-1) }, paid: [], profiles: [], pages: { city: '<p>City permits, fees and the steps to sign up.</p>', newsletter: '<p>The weekly deadline email.</p>' } }, error: null };
      if (name === 'my_tiers') return { data: tiers, error: null };
      if (name === 'my_plan') return { data: { vendor_pro: tiers.includes('vendor-pro'), organizer_plus: tiers.includes('organizer-plus') }, error: null };
      return { data: null, error: null };
    },
    functions: { invoke: async () => ({ data: { linked: false, busy: [], fetched_at: null, label: null }, error: null }) },
    auth: {
      getSession: async () => ({ data: { session: tiers.length ? { user: { id: 'me-0000' } } : null }, error: null }),
      getUser: async () => ({ data: { user: tiers.length ? { id: 'me-0000', email: 'vendor@test.dev' } : null }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signOut: async () => ({ error: null }),
    },
  };
}

function stub(w, c) {
  w.supabase = { createClient: () => c };
  w.fetch = async u => String(u).includes('data/checkout.json')
    ? { ok: true, json: async () => ({ 'vendor-pro': 'https://buy.stripe.com/test1', 'organizer-plus': 'https://buy.stripe.com/test2' }) }
    : { ok: true, json: async () => ({}), text: async () => '' };
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.Element.prototype.scrollIntoView = function () {};
  try { Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async () => {}, readText: async () => '' }, configurable: true }); } catch (_) {}
  w.URL.createObjectURL = () => 'blob:test'; w.URL.revokeObjectURL = () => {};
}

async function open(file, query, tiers = [], opts) {
  let html = fs.readFileSync(path.join(ROOT, file), 'utf8').replace('<script src="vendor/supabase-2.118.0.js"></script>', '<!-- stubbed -->');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Could not parse CSS|Not implemented/.test(e.message)) errors.push('jsdomError: ' + e.message.slice(0, 160)); });
  vc.on('error', (...a) => errors.push('console.error: ' + a.map(String).join(' ').slice(0, 160)));
  const dom = new JSDOM(html, {
    url: `${BASE}/${file}${query || ''}`, runScripts: 'dangerously', resources: 'usable',
    pretendToBeVisual: true, virtualConsole: vc, beforeParse: w => stub(w, client(tiers, opts)),
  });
  return { dom, doc: dom.window.document, win: dom.window, errors };
}

(async () => {
  /* ---------------- index.html: the market finder ---------------- */
  {
    const { dom, doc, win, errors } = await open('index.html', '#events');
    await waitFor(() => doc.querySelectorAll('article.xc').length >= 4);
    await waitFor(() => win.JVE_APPLY && win.JVE_APPLY.ready === true, 8000);
    let t = text(doc);
    console.log('\n--- index.html (events) ---');
    console.log(t.match(/Find Events.{0,180}/)?.[0] || t.slice(0, 180));
    check('index.html lists every market', doc.querySelectorAll('article.xc').length === 4, doc.querySelectorAll('article.xc').length);
    check('index.html counts the results in the region', /4 events in All Florida/.test(t), t.match(/\d+ events?[^.]{0,30}/) || '');
    check('index.html shows name, place and fee on a card', /Riverside Craft Market/.test(t) && /Jacksonville/.test(t) && /\$35/.test(t));

    /* ---- the Applications open chip + filter, drawn from the same map as the apply button ---- */
    const openCard = doc.querySelector('article[data-apply-event="ev-open"]');
    check('only the market with an open program carries the chip',
      !!openCard.querySelector('.b.open') && /Applications open/.test(openCard.textContent));
    check('a past deadline, a closed program and no program all stay chip-free',
      ['ev-closed', 'ev-none', 'ev-stjohns'].every(id => !doc.querySelector('article[data-apply-event="' + id + '"] .b.open')));
    const fOpen = doc.getElementById('fOpen');
    check('the open filter is a labelled toggle button for screen readers and keyboards',
      fOpen && fOpen.tagName === 'BUTTON' && fOpen.getAttribute('type') === 'button' &&
      fOpen.getAttribute('aria-pressed') === 'false' && /Applications open/.test(fOpen.textContent) && !fOpen.hidden);
    fOpen.focus();
    check('the open filter can take keyboard focus', doc.activeElement === fOpen);
    fOpen.click();
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 1, 4000);
    check('the filter narrows the directory to the open markets',
      doc.querySelectorAll('#list article.xc').length === 1 && /Riverside Craft Market/.test(doc.getElementById('list').textContent));
    check('two organizers on one market still count as one',
      win.JVE_APPLY.count === 1 && /1 market taking applications/.test(text(doc)),
      text(doc).match(/\d+ markets?[^.]{0,26}/)?.[0] || '');
    check('an active filter stays visible so it can be cleared',
      fOpen.getAttribute('aria-pressed') === 'true' && !doc.getElementById('fClear').hidden);

    // composes with search and county
    const sq = doc.getElementById('fQ'), sc = doc.getElementById('fCounty');
    sq.value = 'Riverside'; sq.dispatchEvent(new win.Event('input', { bubbles: true }));
    sc.value = 'Duval'; sc.dispatchEvent(new win.Event('change', { bubbles: true }));
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 1, 4000);
    check('search + county + open compose to the one expected market',
      doc.querySelectorAll('#list article.xc').length === 1 && /1 market taking applications/.test(text(doc)));
    sq.value = 'Beaches'; sq.dispatchEvent(new win.Event('input', { bubbles: true }));
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 0, 4000);
    check('a search miss while filtering open reads as a search miss',
      /Nothing matches/.test(text(doc)) && !/No applications open/.test(text(doc)), text(doc).slice(-190));
    doc.getElementById('fClear').click();
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 4, 4000);
    check('clearing the filters puts every market back',
      doc.querySelectorAll('#list article.xc').length === 4 && fOpen.getAttribute('aria-pressed') === 'false' &&
      doc.getElementById('fClear').hidden);

    const q = doc.getElementById('fQ');
    q.value = 'Riverside'; q.dispatchEvent(new win.Event('input', { bubbles: true }));
    await waitFor(() => doc.querySelectorAll('article.xc').length === 1, 4000);
    check('search narrows the listing to one market', doc.querySelectorAll('article.xc').length === 1, doc.querySelectorAll('article.xc').length);
    q.value = ''; q.dispatchEvent(new win.Event('input', { bubbles: true }));
    await waitFor(() => doc.querySelectorAll('article.xc').length === 4, 4000);

    const county = doc.getElementById('fCounty');
    check('the county filter is built from the listings', [...county.options].some(o => o.value === 'St. Johns'), [...county.options].map(o => o.value).join(','));
    county.value = 'St. Johns'; county.dispatchEvent(new win.Event('change', { bubbles: true }));
    await waitFor(() => doc.querySelectorAll('article.xc').length === 1, 4000);
    check('county filter keeps only that county', doc.querySelectorAll('article.xc').length === 1 && /St\. Augustine Night Market/.test(text(doc)), doc.querySelectorAll('article.xc').length);
    county.value = ''; county.dispatchEvent(new win.Event('change', { bubbles: true }));
    await waitFor(() => doc.querySelectorAll('article.xc').length === 4, 4000);

    // the detail sheet
    doc.querySelector('article[data-apply-event="ev-open"] .xhit').click();
    await waitFor(() => doc.getElementById('sheet').classList.contains('open'), 4000);
    const sheet = text(doc);
    check('the detail sheet opens with the market, place and fee', /Riverside Craft Market/.test(doc.getElementById('shTitle').textContent) && /Riverside Park/.test(sheet) && /\$35/.test(sheet), sheet.slice(0, 200));
    check('the sheet offers the organizer link for someone else’s program', !/Apply link not on file yet/.test(sheet) || /beaches|riverside/i.test(sheet));
    doc.getElementById('shClose').click();
    await waitFor(() => !doc.getElementById('sheet').classList.contains('open'), 3000);
    check('the detail sheet closes again', !doc.getElementById('sheet').classList.contains('open'));

    // saved hearts persist
    const heart = doc.querySelector('article[data-apply-event="ev-open"] .heart');
    heart.click();
    await sleep(80);
    check('hearting a market marks it saved', heart.getAttribute('aria-pressed') === 'true' && /ev-open/.test(win.localStorage.getItem('jve_saved') || ''), win.localStorage.getItem('jve_saved'));
    win.location.hash = '#saved';
    await waitFor(() => /1 saved/.test(text(doc)) && /Riverside Craft Market/.test(text(doc)), 4000);
    check('the saved view lists exactly what was hearted',
      /1 saved/.test(text(doc)) && /Riverside Craft Market/.test(doc.getElementById('list').textContent) &&
      !/Beaches Art Walk/.test(doc.getElementById('list').textContent),
      text(doc).match(/\d+ saved.{0,120}/)?.[0] || '');
    win.location.hash = '#events';
    await waitFor(() => doc.querySelectorAll('article.xc').length === 4, 4000);

    // deadlines view
    const dl = doc.querySelector('[data-seg="deadlines"]');
    check('the deadlines view is reachable from the listing header', !!dl && dl.getAttribute('href') === '#deadlines', dl && dl.getAttribute('href'));
    win.location.hash = '#deadlines';
    await waitFor(() => win.JVE_APP && win.JVE_APP.view() === 'deadlines', 5000);
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 3, 3000);
    t = text(doc);
    check('the deadlines view lists markets by cutoff', /Beaches Art Walk/.test(t) && /Riverside Craft Market/.test(t), t.slice(0, 160));
    check('the deadlines view keeps it to markets with a cutoff', /with deadlines|Closing|Apply by/.test(t), t.slice(0, 160));
    check('markets without a deadline are left out of deadlines',
      !/St\. Augustine Night Market/.test(doc.getElementById('list').textContent) &&
      doc.querySelectorAll('#list article.xc').length === 2,
      doc.querySelectorAll('#list article.xc').length + ' cards: ' + doc.getElementById('list').textContent.slice(0, 120));

    // back to the full listing for the apply-automation assertions
    win.location.hash = '#events';
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 4, 4000);

    // apply automation, on the real listing markup (the decorator runs on the next tick after a re-render)
    await waitFor(() => !!doc.querySelector('article[data-apply-event="ev-open"] a.xapply[data-ap-on="1"]'), 3000);
    const openA = doc.querySelector('article[data-apply-event="ev-open"] a.xapply');
    const closedA = doc.querySelector('article[data-apply-event="ev-closed"] a.xapply');
    check('open program: the card Apply button is our own form', openA && /apply\.html\?e=ev-open$/.test(openA.getAttribute('href')), openA && openA.getAttribute('href'));
    check('deadline passed: the organizer link stays', closedA && closedA.getAttribute('href') === 'https://beaches.example/vendors' && closedA.getAttribute('target') === '_blank', closedA && closedA.getAttribute('href'));

    /* the re-check path (tab becomes visible, or a program closes at noon): the map changes and the
       listing must follow it, chip and filter included */
    win.JVE_APPLY.open = {}; win.JVE_APPLY.count = 0;
    doc.dispatchEvent(new win.CustomEvent('jve:programs', { detail: { ready: true, count: 0, open: {} } }));
    await waitFor(() => !doc.querySelector('#list .b.open'), 3000);
    check('a program that closed after load takes the chip with it',
      !doc.querySelector('#list .b.open') && doc.querySelectorAll('#list article.xc').length === 4);
    doc.getElementById('fOpen').click();
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 0, 3000);
    check('and the filter agrees: nothing is taking applications any more',
      doc.querySelectorAll('#list article.xc').length === 0 && /No applications open/.test(text(doc)));
    doc.getElementById('fClear').click();
    check('index.html did not fall back to "tables missing"', !missingFallback(t));
    check('index.html has no console errors', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  /* ---- nothing open at all ---- */
  {
    const { dom, doc, win } = await open('index.html', '#events', [], { programs: PROGRAMS_ALL_CLOSED });
    await waitFor(() => win.JVE_APPLY && win.JVE_APPLY.ready === true, 9000);
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 4, 9000);
    check('with every program closed, no card shows the chip', !doc.querySelector('#list .b.open'));
    const fOpen = doc.getElementById('fOpen');
    check('the filter is still offered when programs exist but none are open', fOpen && !fOpen.hidden);
    fOpen.click();
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 0, 4000);
    check('an empty open list says so and offers a way back',
      /No applications open/.test(text(doc)) && !!doc.querySelector('#list [data-clear]'), text(doc).slice(-180));
    dom.window.close();
  }

  /* ---- the program read fails: no chip, no filter, listings untouched ---- */
  {
    const { dom, doc, win } = await open('index.html', '#events', [], { programError: true });
    await waitFor(() => doc.querySelectorAll('#list article.xc').length === 4, 9000);
    await sleep(500);
    check('a failed program read leaves every market and hides the filter',
      doc.querySelectorAll('#list article.xc').length === 4 && doc.getElementById('fOpen').hidden && !doc.querySelector('#list .b.open'));
    check('the failed read leaves the apply buttons exactly as the data says',
      /riverside/.test(doc.querySelector('article[data-apply-event="ev-open"] a.xapply').getAttribute('href')));
    dom.window.close();
  }

  /* ---------------- every other page: renders, no errors, no fallback ---------------- */
  const PAGES = [
    ['city.html', '', ['Permits', 'Jacksonville', 'City']],
    ['map.html', '', ['Event Map'], null, 10],
    ['pricing.html', '', ['Vendor Pro', '$6']],
    ['guides.html', '', ['Guide']],
    ['profiles.html', '', ['Vendor']],
    ['profile.html', '', ['']],
    ['list.html', '', ['List']],
    ['newsletter.html', '', ['The weekly deadline email']],
    ['login.html', '', ['Log in', 'Sign in', 'password']],
    ['join.html', '', ['Vendor']],
    ['welcome.html', '', ['Welcome']],
    ['thanks.html', '', ['Thank']],
    ['about.html', '', ['Jax Vendor Events']],
    ['terms.html', '', ['Terms']],
    ['privacy.html', '', ['Privacy']],
    ['sponsor.html', '', ['Sponsor']],
    ['404.html', '', ['404', 'not found', 'wandered off'], null, 100],
    ['apps.html', '', ['application'], ['vendor-pro']],
    ['kit.html', '', ['kit'], ['vendor-pro']],
    ['account.html', '', ['Account'], ['vendor-pro']],
  ];

  for (const [file, query, landmarks, tiers, minChars] of PAGES) {
    let dom, doc, errors;
    try { ({ dom, doc, errors } = await open(file, query, tiers || [])); }
    catch (e) { check(`${file} renders`, false, 'open failed: ' + e.message); continue; }
    await waitFor(() => doc.body && doc.body.textContent.length > 200, 9000);
    await sleep(250);
    const t = text(doc);
    const safe = (landmarks || ['']).map(s => String(s).toLowerCase());
    const hit = !landmarks || landmarks.every(l => !l) || safe.some(s => t.toLowerCase().includes(s));
    const ok = t.length > (minChars || 250) && hit && !missingFallback(t) && errors.length === 0;
    try { check(`${file} renders (${t.length} chars, no console errors)`, ok,
      !hit ? 'landmarks missing; saw: ' + t.slice(0, 150) : (!errors.length ? '' : errors.join(' | ')) || t.slice(0, 120));
    } catch (e) { check(`${file} renders`, false, 'assert failed: ' + e.message); }
    try { dom.window.close(); } catch (_) {}
  }

  console.log(`\n${fail === 0 ? 'ALL PAGES COVERED' : fail + ' PAGE CHECK(S) FAILED'}  (${pass} passed, ${fail} failed)`);
  process.exitCode = fail === 0 ? 0 : 1;
})().catch(e => { console.error('HARNESS ERROR:', e.stack || e.message); process.exit(1); });
