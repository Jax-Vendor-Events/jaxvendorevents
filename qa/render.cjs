/* Renders the four workspace pages headlessly (jsdom) against the REAL Postgres schema.
   The fake window.supabase client is not canned data: every .from()/.rpc() call runs SQL on PGlite
   as the signed-in member (set role authenticated + JWT claims), so the pages see exactly what RLS
   lets them see. Run: cd qa && node render.cjs                                          */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { JSDOM, VirtualConsole } = require('jsdom');
const { freshDb, as, asAnon, asRoot, IDS, SEED } = require('./db_setup.cjs');

const ROOT = path.join(__dirname, '..');
const BASE = 'http://127.0.0.1:3000';
const EVENTS = [
  { id: 'ev-1', name: 'Riverside Craft Market', city: 'Jacksonville', county: 'Duval', dates: ['2026-12-13'] },
  { id: 'ev-2', name: 'Beaches Night Market', city: 'Jacksonville Beach', county: 'Duval', dates: ['2026-12-19'] },
  { id: 'ev-b1', name: 'Bartram Park Market', city: 'Jacksonville', county: 'Duval', dates: ['2026-12-05'] },
  { id: 'ev-b2', name: 'Mandarin Night Market', city: 'Jacksonville', county: 'Duval', dates: ['2026-12-06'] },
  { id: 'ev-b3', name: 'Riverside Makers Fair', city: 'Jacksonville', county: 'Duval', dates: ['2026-12-07'] },
  { id: 'ev-b4', name: 'San Marco Sunday Market', city: 'Jacksonville', county: 'Duval', dates: ['2026-12-08'] },
  { id: 'ev-b5', name: 'Atlantic Beach Pop-Up', city: 'Atlantic Beach', county: 'Duval', dates: ['2026-12-09'] },
];
const TIERS = { [IDS.org]: ['organizer-plus'], [IDS.pro]: ['vendor-pro'] };

let db, pass = 0, fail = 0;
const check = (name, ok, detail) => {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  -> ' + String(detail).slice(0, 300) : ''}`); }
};
const days = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

/* ---------- a PostgREST-shaped client backed by real SQL ---------- */
function makeClient(uid) {
  // PostgREST sends `date` as 'YYYY-MM-DD' and `timestamptz` as an ISO timestamp; PGlite hands back
  // JS Dates, so normalise by column name to keep the pages on production-shaped data.
  const normalise = rows => rows.map(r => {
    const out = {};
    for (const [k, v] of Object.entries(r)) {
      out[k] = v instanceof Date
        ? (/_at$/.test(k) ? v.toISOString() : v.toISOString().slice(0, 10))
        : v;
    }
    return out;
  });
  const sqlRun = async (text, params) => normalise((await db.query(text, params)).rows);
  class Query {
    constructor(table) {
      Object.assign(this, { table, op: 'select', cols: '*', filters: [], orderBy: null, lim: null, single: null, payload: null, onConflict: null });
    }
    select(cols) { this.cols = cols || '*'; return this; }
    eq(c, v) { this.filters.push({ c, op: '=', v }); return this; }
    in(c, arr) { this.filters.push({ c, op: 'in', v: arr }); return this; }
    is(c, v) { this.filters.push({ c, op: v === null ? 'is null' : 'is not null' }); return this; }
    not(c, op, v) { this.filters.push({ c, op: v === null ? 'is not null' : 'is null' }); return this; }
    order(c, o) { this.orderBy = { c, asc: !o || o.ascending !== false }; return this; }
    limit(n) { this.lim = n; return this; }
    maybeSingle() { this.single = 'maybe'; return this; }
    single() { this.single = 'one'; return this; }
    insert(payload) { this.op = 'insert'; this.payload = payload; return this; }
    update(payload) { this.op = 'update'; this.payload = payload; return this; }
    upsert(payload, opts) { this.op = 'upsert'; this.payload = payload; this.onConflict = opts && opts.onConflict; return this; }
    delete() { this.op = 'delete'; return this; }
    then(res, rej) { return this.exec().then(res, rej); }

    async exec() {
      const params = [];
      const buildWhere = () => {
        if (!this.filters.length) return '';
        return 'where ' + this.filters.map(f => {
          if (f.op === 'in') {
            const holders = f.v.map(v => { params.push(v); return '$' + params.length; });
            return `${f.c} in (${holders.join(',')})`;
          }
          if (f.op === 'is null' || f.op === 'is not null') return `${f.c} ${f.op}`;
          params.push(f.v);
          return `${f.c} ${f.op} $${params.length}`;
        }).join(' and ');
      };
      try {
        if (this.op === 'select') {
          const cols = this.cols === '*' ? '*' : this.cols.split(',').map(s => s.trim()).join(', ');
          let sql = `select ${cols} from public.${this.table} ${buildWhere()}`;
          if (this.orderBy) sql += ` order by ${this.orderBy.c} ${this.orderBy.asc ? 'asc' : 'desc'}`;
          if (this.lim) sql += ` limit ${this.lim}`;
          let rows = await sqlRun(sql, params);
          if (this.single) rows = rows[0] || null;
          return { data: rows, error: null };
        }
        if (this.op === 'insert' || this.op === 'upsert') {
          const row = Array.isArray(this.payload) ? this.payload[0] : this.payload;
          const keys = Object.keys(row);
          const vals = keys.map(k => { params.push(row[k]); return '$' + params.length; });
          const conflict = this.op === 'upsert'
            ? ` on conflict (${this.onConflict}) do update set ` + keys.map(k => `${k} = excluded.${k}`).join(', ')
            : '';
          let rows = await sqlRun(
            `insert into public.${this.table} (${keys.join(',')}) values (${vals.join(',')})${conflict} returning *`,
            params);
          if (this.single) rows = rows[0] || null;
          return { data: rows, error: null };
        }
        if (this.op === 'update') {
          const keys = Object.keys(this.payload);
          const sets = keys.map(k => { params.push(this.payload[k]); return `${k} = $${params.length}`; }).join(', ');
          const sql = `update public.${this.table} set ${sets} ${buildWhere()} returning *`;
          let rows = await sqlRun(sql, params);
          if (this.single) rows = rows[0] || null;
          return { data: rows, error: null };
        }
        if (this.op === 'delete') {
          const rows = await sqlRun(`delete from public.${this.table} ${buildWhere()} returning *`, params);
          return { data: rows, error: null };
        }
      } catch (e) {
        return { data: null, error: { message: e.message, code: e.code } };
      }
      return { data: null, error: { message: 'unsupported op ' + this.op } };
    }
  }

  const tiers = TIERS[uid] || [];
  return {
    from: t => new Query(t),
    rpc: async (name, args) => {
      if (name === 'my_tiers') return { data: tiers, error: null };
      if (name === 'get_site') return { data: { access: 'full', events: { events: EVENTS, updated_at: days(-1) } }, error: null };
      if (name === 'my_plan') return { data: { vendor_pro: tiers.includes('vendor-pro'), organizer_plus: tiers.includes('organizer-plus') }, error: null };
      if (name === 'apply_batch') {
        try {
          const r = await db.query(
            `select public.apply_batch(
               (select array_agg(x::uuid) from jsonb_array_elements_text($1::jsonb) x),
               $2::jsonb, $3::jsonb, $4::text) as r`,
            [JSON.stringify(args.p_programs || []), JSON.stringify(args.p_booths || {}),
             JSON.stringify(args.p_answers || {}), args.p_note ?? null]);
          return { data: r.rows[0].r, error: null };
        } catch (e) { return { data: null, error: { message: e.message } }; }
      }
      /* the two booth-fee functions run for real, as the member the page is rendered as */
      if (name === 'booth_fee_claim' || name === 'booth_fee_confirm') {
        const types = { p_app: 'uuid', p_id: 'uuid', p_ok: 'boolean', p_method: 'text', p_reference: 'text' };
        const keys = Object.keys(args || {});
        try {
          const r = await db.query(
            `select public.${name}(${keys.map((k, i) => `$${i + 1}::${types[k] || 'text'}`).join(',')}) as r`,
            keys.map(k => args[k]));
          return { data: r.rows[0].r, error: null };
        } catch (e) { return { data: null, error: { message: e.message } }; }
      }
      return { data: null, error: null };
    },
    auth: {
      getSession: async () => (uid ? { data: { session: { user: { id: uid } } }, error: null } : { data: { session: null }, error: null }),
      getUser: async () => (uid
        ? { data: { user: { id: uid, email: uid.slice(0, 8) + '@test.dev' } }, error: null }
        : { data: { user: null }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signOut: async () => ({ error: null }),
    },
  };
}

/* ---------- jsdom ---------- */
function stubWindow(w, client) {
  w.supabase = { createClient: () => client };
  w.fetch = async (u) => {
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
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async () => {}, readText: async () => '' }, configurable: true });
  w.URL.createObjectURL = () => 'blob:test';
  w.URL.revokeObjectURL = () => {};
}

async function render(file, query, uid) {
  if (uid) await as(db, uid); else await asAnon(db);
  const client = makeClient(uid);
  let html = fs.readFileSync(path.join(ROOT, file), 'utf8');
  html = html.replace('<script src="vendor/supabase-2.118.0.js"></script>', '<!-- supabase stubbed -->');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push('jsdomError: ' + e.message));
  vc.on('error', (...a) => errors.push('console.error: ' + a.map(String).join(' ')));
  const dom = new JSDOM(html, {
    url: `${BASE}/${file}${query || ''}`,
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse: w => stubWindow(w, client),
  });
  const doc = dom.window.document;
  return { dom, doc, errors };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(doc, fn, ms = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (fn(doc)) return true; } catch (_) {}
    await sleep(60);
  }
  return false;
}
const text = doc => doc.body.textContent.replace(/\s+/g, ' ');
const missingFallback = t => /not switched on|needs its tables|not installed yet|tables are not installed/i.test(t);

/* ---------- seed ---------- */
async function seed() {
  await db.exec(SEED);
  const { rows: [p] } = await db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, event_date, closes_on, booth_capacity, fee_cents, questions)
     values ('ev-1', $1, 'Riverside Craft Market', $2, $3, 4, 3500,
             '[{"label":"What do you sell?","type":"text","required":true},{"label":"Do you need power?","type":"select","options":["Yes","No"]}]'::jsonb)
     returning id`, [IDS.org, days(20), days(10)]);
  await db.query(
    `insert into public.market_applications
       (program_id, event_id, business_name, contact_name, email, vendor_id, status, fee_cents, booth_type, answers, offer_expires_at)
     values ($1,'ev-1','Sunrise Soap Co','Ana Rivera','soap@sunrisesoap.test',$2,'approved',3500,'10x10',
             '{"What do you sell?":"handmade soap"}'::jsonb, now()+interval '6 days'),
            ($1,'ev-1','Clay & Co Pottery','Ben Okafor','pottery@clayandco.test',$3,'submitted',3500,'10x20',
             '{"What do you sell?":"pottery"}'::jsonb, null)`,
    [p.id, IDS.vendorA, IDS.vendorB]);
  // a Duval county for the batch pass: differing booth types, an extra required question, one closing today
  await db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, event_date, closes_on, booth_capacity, fee_cents, booth_types, questions)
     values ('ev-b1',$1,'Bartram Park Market',$2,$3,2,2500,array['10x10','10x20'],'[]'::jsonb),
            ('ev-b2',$1,'Mandarin Night Market',$2,$3,1,4000,array['10x20'],'[]'::jsonb),
            ('ev-b3',$1,'Riverside Makers Fair',$2,$3,5,1500,array['10x10','10x20','other'],
             '[{"label":"Do you need power?","type":"select","required":true,"options":["Yes","No"]}]'::jsonb),
            ('ev-b4',$1,'San Marco Sunday Market',$2,$4,3,1000,array['10x10','10x20'],'[]'::jsonb),
            ('ev-b5',$1,'Atlantic Beach Pop-Up',$2,$3,4,1200,array['10x10','10x20'],'[]'::jsonb)`,
    [IDS.org, days(20), days(10), days(0)]);
  await db.query(`update public.market_programs set auto_approve = true where event_id = 'ev-b2'`);
  // one market in the county the vendor already applied to: the pass must say so, not fail
  const { rows: [b5] } = await db.query(`select id from public.market_programs where event_id = 'ev-b5'`);
  await db.query(
    `insert into public.market_applications
       (program_id, event_id, business_name, contact_name, email, vendor_id, status, fee_cents, booth_type, answers)
     values ($1,'ev-b5','Old Grove Jams','Dev Patel','jams@oldgrove.test',$2,'submitted',1200,'10x10','{}'::jsonb)`,
    [b5.id, IDS.vendorD]);
  // the organizer is a vendor too: one of their own approved applications must NOT appear as a stop source
  const { rows: [trip] } = await db.query(
    `insert into public.itineraries (owner_id, name, season, is_public)
     values ($1,'Spring markets','2027',true) returning id, share_slug`, [IDS.pro]);
  await db.query(
    `insert into public.itinerary_stops (itinerary_id, owner_id, title, city, on_date, booth, fee_cents, status)
     values ($1,$2,'Downtown Market','Jacksonville',$3,'A12',3000,'paid'),
            ($1,$2,'Riverside Night Market','Jacksonville',$3,'B04',2500,'confirmed'),
            ($1,$2,'Beaches Art Walk','Jacksonville Beach',$4,'',0,'planned')`,
    [trip.id, IDS.pro, days(6), days(20)]);
  await db.query(
    `insert into public.market_outbox (user_id, kind, subject, body, href, dedupe_key)
     values ($1,'application_approved','You are in: Riverside Craft Market','Your booth is held until Dec 1.','itinerary.html','seed:1')`,
    [IDS.pro]);
  // a bad import must not be able to turn a notification into a clickable script
  await db.query(
    `insert into public.market_outbox (user_id, kind, subject, body, href, dedupe_key)
     values ($1,'bad_import','Bad import','Do not click this.','javascript:alert(1)','seed:2')`,
    [IDS.pro]);
  await asRoot(db);
  return { p, trip };
}

/* ---------- the four pages ---------- */
(async () => {
  db = await freshDb();
  const { p, trip } = await seed();
  console.log('seeded program', p.id, 'and itinerary', trip.id, '| slug', trip.share_slug);

  // 1. apply.html — a free vendor sees a real application form
  {
    const { dom, doc, errors } = await render('apply.html', '?e=ev-1', IDS.vendorD);
    const ok = await waitFor(doc, d => /Apply in one form/.test(text(d)));
    const t = text(doc);
    console.log('\n--- apply.html (free vendor, ?e=ev-1) ---');
    console.log(t.match(/Vendor application.{0,220}/)?.[0] || t.slice(0, 220));
    check('apply.html paints the application form', ok && /Apply in one form/.test(t));
    check('apply.html shows the program fee and deadline', /\$35 booth fee/.test(t) && /Applications close/.test(t), t.slice(0, 200));
    check("apply.html renders the organizer's question", /What do you sell\?/.test(t) && /Do you need power\?/.test(t));
    check('apply.html prefills the apply kit', doc.getElementById('apBusiness').value === 'Old Grove Jams',
      doc.getElementById('apBusiness').value);
    check('apply.html did not fall back to "tables missing"', !missingFallback(t));
    check('apply.html has no console errors', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  // 1b. apply.html with no ?e — one county pass: shared questions, a booth per market, live results
  {
    await asRoot(db);
    const { rows: bProgs } = await db.query(
      `select event_id, id from public.market_programs where event_id like 'ev-b%' order by event_id`);
    const pid = Object.fromEntries(bProgs.map(r => [r.event_id, r.id]));
    const { dom, doc, errors } = await render('apply.html', '', IDS.vendorD);
    const ok = await waitFor(doc, d => /One pass, every market you tick/.test(text(d)), 9000);
    const t = text(doc);
    console.log('\n--- apply.html (county batch pass) ---');
    check('apply.html lists open markets to tick for one pass', ok && /Bartram Park Market/.test(t));
    check('the batch list groups markets by county', /Duval County/.test(t), t.slice(0, 300));
    check('the batch button starts disabled until a market is ticked', !!doc.getElementById('bSend')?.disabled);
    const picks = [...doc.querySelectorAll('[data-pick]')].map(b => b.getAttribute('data-pick'));
    check('every open market in the county is tickable',
      picks.length === 6 && ['ev-b1', 'ev-b2', 'ev-b3', 'ev-b4', 'ev-b5'].every(k => picks.includes(pid[k])),
      picks.join(','));
    check('the page ticks programs, the unit apply_batch writes',
      picks.every(v => /^[0-9a-f-]{36}$/.test(v)), picks.join(','));

    const opts = id => [...doc.querySelectorAll(`[data-booth="${id}"] option`)].map(o => o.value);
    check('a market offers only the booth types it sells',
      opts(pid['ev-b1']).join(',') === '10x10,10x20' && opts(pid['ev-b2']).join(',') === '10x20',
      opts(pid['ev-b1']).join(',') + ' | ' + opts(pid['ev-b2']).join(','));
    check('the booth defaults to the profile preference where the market offers it',
      doc.querySelector(`[data-booth="${pid['ev-b1']}"]`).value === '10x10',
      doc.querySelector(`[data-booth="${pid['ev-b1']}"]`).value);

    doc.querySelector('[data-all="Duval"]').click();
    const counted = await waitFor(doc, d => /Apply to 6 markets/.test(text(d)), 4000);
    check('selecting the county counts every market', counted,
      text(doc).match(/Apply to \d+ markets/)?.[0] || '');
    const asked = [...doc.querySelectorAll('#bQs [data-q]')].map(e => e.getAttribute('data-q'));
    check('each required question is asked once for the whole county',
      asked.length === 2 && asked.includes('What do you sell?') && asked.includes('Do you need power?'),
      asked.join(' | '));
    check('a required question is prefilled from the vendor profile',
      (doc.querySelector('[data-q="What do you sell?"]').value || '').length > 0,
      doc.querySelector('[data-q="What do you sell?"]').value);

    const b1 = doc.querySelector(`[data-booth="${pid['ev-b1']}"]`);
    b1.value = '10x20';
    b1.dispatchEvent(new dom.window.Event('change'));
    const power = doc.querySelector('[data-q="Do you need power?"]');
    power.value = 'No';
    power.dispatchEvent(new dom.window.Event('change'));

    // the deadline passes on one market while the page is open
    await asRoot(db);
    await db.query(`update public.market_programs set closes_on = $1 where event_id = 'ev-b4'`, [days(-1)]);
    await as(db, IDS.vendorD);

    // jsdom does not submit a form from a button click, so drive the form's own submit event
    doc.getElementById('apBatch').dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    const shown = await waitFor(doc, d => /Sent to 4 markets/.test(text(d)), 15000);

    const rt = text(doc);
    const rowFor = name => [...doc.querySelectorAll('#bRes li')].find(li => li.textContent.includes(name));
    console.log('batch results ->', [...doc.querySelectorAll('#bRes li')].map(li => li.textContent.trim()).join(' | '));
    check('the county pass sends every open market', shown &&
      ['Bartram Park Market', 'Mandarin Night Market', 'Riverside Makers Fair', 'Riverside Craft Market']
        .every(n => /Sent|Approved|Waitlisted/.test(rowFor(n)?.textContent || '')),
      [...doc.querySelectorAll('#bRes li')].map(li => li.textContent.trim()).join(' | '));
    check('the auto-approve market comes back approved',
      /Approved/.test(rowFor('Mandarin Night Market')?.textContent || ''),
      rowFor('Mandarin Night Market')?.textContent || '');
    check('the market whose deadline passed reports its own reason',
      /Closed/.test(rowFor('San Marco Sunday Market')?.textContent || ''),
      rowFor('San Marco Sunday Market')?.textContent || '');
    check('a market the vendor already applied to says so, by name',
      /Already applied/.test(rowFor('Atlantic Beach Pop-Up')?.textContent || ''),
      rowFor('Atlantic Beach Pop-Up')?.textContent || '');
    check('each result shows the booth that was sent',
      /10×20 booth/.test(rowFor('Bartram Park Market')?.textContent || ''),
      rowFor('Bartram Park Market')?.textContent || '');
    check('a market that required an answer shows it was sent',
      /1 answer/.test(rowFor('Riverside Makers Fair')?.textContent || ''),
      rowFor('Riverside Makers Fair')?.textContent || '');
    check('the page reports how many went', /Sent to 4 markets/.test(rt), rt.slice(0, 160));
    check('the county batch had no console errors', errors.length === 0, errors.join(' | '));

    await asRoot(db);
    const { rows: wrote } = await db.query(
      `select p.event_id, a.booth_type, a.answers, a.vendor_id
         from public.market_applications a join public.market_programs p on p.id = a.program_id
        where a.vendor_id = $1 and p.event_id like 'ev-b%' order by p.event_id`, [IDS.vendorD]);
    const booths = Object.fromEntries(wrote.map(r => [r.event_id, r.booth_type]));
    check('the page wrote one row per accepted market with the chosen booth',
      wrote.length === 4 && booths['ev-b1'] === '10x20' && booths['ev-b2'] === '10x20' && booths['ev-b3'] === '10x10',
      JSON.stringify(booths));
    check('an already-applied market is not applied to twice', wrote.filter(r => r.event_id === 'ev-b5').length === 1,
      JSON.stringify(wrote.map(r => r.event_id)));
    check('the required answer is stored only against the market that asked',
      wrote.find(r => r.event_id === 'ev-b3')?.answers['Do you need power?'] === 'No' &&
      !('Do you need power?' in (wrote.find(r => r.event_id === 'ev-b1')?.answers || {})),
      JSON.stringify(wrote.map(r => r.answers)));
    // put the schema back: the desk below expects its own program to be the one it opens
    await db.query(`delete from public.market_programs where event_id like 'ev-b%'`);
    dom.window.close();
  }

  // 2. itinerary.html — Vendor Pro sees the season with stops and the double-booking flag
  {
    const { dom, doc, errors } = await render('itinerary.html', '', IDS.pro);
    const ok = await waitFor(doc, d => /Downtown Market/.test(text(d)));
    const t = text(doc);
    console.log('\n--- itinerary.html (Vendor Pro) ---');
    console.log(t.match(/My itinerary.{0,300}/)?.[0] || t.slice(0, 300));
    check('itinerary.html paints the itinerary and its stops', ok && /Spring markets/.test(t) && /Riverside Night Market/.test(t) && /Beaches Art Walk/.test(t));
    check('itinerary.html flags two markets on one day', /Two markets this day/.test(t));
    check('itinerary.html totals the booth fees', /\$30/.test(t) && /\$25/.test(t), t.slice(0, 300));
    check('itinerary.html shows the notification inbox', /You are in: Riverside Craft Market/.test(t) || /Notifications/.test(t));
    check('the inbox renders a hostile href as text, never as a link',
      /Bad import/.test(t) && !doc.querySelector('.ws-list a[href^="javascript:"]') && !/href="javascript:/i.test(doc.body.innerHTML),
      (doc.querySelector('.ws-list a[href^="javascript:"]') || {}).outerHTML || 'clean');
    check('itinerary.html did not fall back to "tables missing"', !missingFallback(t));
    check('itinerary.html has no console errors', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  // 3. desk.html — the organizer sees the program, then the pipeline, then the money
  {
    const { dom, doc, errors } = await render('desk.html', '', IDS.org);
    const ok = await waitFor(doc, d => /Riverside Craft Market/.test(text(d)));
    let t = text(doc);
    console.log('\n--- desk.html (Organizer Plus) ---');
    console.log(t.match(/Organizer desk.{0,260}/)?.[0] || t.slice(0, 260));
    check('desk.html paints the program list', ok && /Riverside Craft Market/.test(t) && /Taking applications/.test(t));
    check('desk.html shows capacity and applications', /4 approved|0 \/ 4|approved/.test(t));

    doc.querySelector('[data-tab="apps"]').click();
    const pipeline = await waitFor(doc, d => /Sunrise Soap Co/.test(text(d)));
    t = text(doc);
    console.log('  pipeline ->', t.match(/Sunrise Soap Co.{0,160}/)?.[0] || '(no applicant found)');
    check('desk.html paints the applicant pipeline', pipeline && /Sunrise Soap Co/.test(t) && /Clay & Co Pottery/.test(t));
    check('desk.html offers approve/waitlist/decline', /Approve/.test(t) && /Waitlist/.test(t) && /Decline/.test(t));
    check('desk.html shows the vendor answer from the application',
      /handmade soap/.test(t) || /Do you need power|What do you sell/.test(t), t.slice(0, 400));

    doc.querySelector('[data-tab="money"]').click();
    const money = await waitFor(doc, d => /Committed booth revenue/.test(text(d)));
    t = text(doc);
    const kpis = [...doc.querySelectorAll('#dPane .ws-kpi')].map(k => ({
      value: k.querySelector('b').textContent.trim(),
      label: k.querySelector('small').textContent.trim(),
    }));
    console.log('  money kpis ->', JSON.stringify(kpis));
    check('desk.html paints the revenue report', money && /Committed booth revenue/.test(t));
    const byLabel = Object.fromEntries(kpis.map(k => [k.label, k.value]));
    check('desk.html committed revenue equals the approved row ($35)', byLabel['Committed booth revenue'] === '$35', JSON.stringify(byLabel));
    check('desk.html collected is $0 while nothing is marked paid', byLabel['Collected'] === '$0', JSON.stringify(byLabel));
    check('desk.html vendor counts match the rows (1 approved, 0 paid)',
      byLabel['Vendors approved'] === '1' && byLabel['Paid / attended'] === '0', JSON.stringify(byLabel));
    check('desk.html did not fall back to "tables missing"', !missingFallback(t));
    check('desk.html has no console errors', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  // 3b. booth fee: the approved vendor records it, the organizer confirms it in the desk
  {
    const { rows: [app] } = await db.query(
      `select id from public.market_applications where vendor_id=$1 and status='approved'`, [IDS.vendorA]);
    const { dom: vdom, doc: vdoc } = await render('apply.html', '?e=ev-1', IDS.vendorA);
    await waitFor(vdoc, d => /I paid/.test(text(d)));
    let tv = text(vdoc);
    check('apply.html asks an approved vendor for the booth fee',
      /Booth fee/.test(tv) && /I paid · record it/.test(tv) && /\$35/.test(tv), tv.slice(0, 220));
    check('the fee card says who is paid and that Jax holds nothing',
      /to Riverside Events/.test(tv) && /market page/.test(tv), tv.slice(0, 260));
    vdom.window.close();

    await as(db, IDS.vendorA);
    await db.query(`select public.booth_fee_claim($1,'square','SQ-9001')`, [app.id]);
    const { dom: v2dom, doc: v2 } = await render('apply.html', '?e=ev-1', IDS.vendorA);
    await waitFor(v2, d => /Awaiting confirmation/.test(text(d)));
    tv = text(v2);
    check('after recording it the vendor sees it waiting on the organizer',
      /Awaiting confirmation/.test(tv) && /SQ-9001/.test(tv), tv.slice(0, 260));
    v2dom.window.close();

    const { dom: ddom, doc: ddoc, errors: derr } = await render('desk.html', '', IDS.org);
    await waitFor(ddoc, d => !!d.querySelector('[data-tab="money"]'), 12000);
    ddoc.querySelector('[data-tab="money"]').click();
    const listed = await waitFor(ddoc, d => /Booth fees to confirm/.test(text(d)));
    const dt = text(ddoc);
    check('the desk lists the payment with the vendor, method and reference',
      listed && /Sunrise Soap Co/.test(dt) && /SQ-9001/.test(dt) && /square/.test(dt), dt.slice(0, 300));
    const ok = ddoc.querySelector('[data-bp][data-ok="1"]');
    if (ok) ok.click();
    const gone = await waitFor(ddoc, d => !d.querySelector('[data-bp]'));
    const k2 = Object.fromEntries([...ddoc.querySelectorAll('#dPane .ws-kpi')].map(k => [
      k.querySelector('small').textContent.trim(), k.querySelector('b').textContent.trim()]));
    check('confirming in the desk clears the queue', gone && !/Booth fees to confirm/.test(text(ddoc)), text(ddoc).slice(0, 200));
    check('the desk counted the confirmed fee as collected and paid',
      k2['Collected'] === '$35' && k2['Paid / attended'] === '1', JSON.stringify(k2));
    check('the desk booth-fee step has no console errors', derr.length === 0, derr.join(' | '));
    ddom.window.close();
  }

  // 4. plans.html — the matrix, logged out
  {
    const { dom, doc, errors } = await render('plans.html', '', null);
    await waitFor(doc, d => /What each plan unlocks/.test(text(d)), 6000);
    const t = text(doc);
    console.log('\n--- plans.html (logged out) ---');
    console.log(t.match(/Plans & features.{0,200}/)?.[0] || t.slice(0, 200));
    check('plans.html paints the plan matrix',
      /What each plan unlocks/.test(t) && /Starter/.test(t) && /Vendor Pro/.test(t) && /Organizer Plus/.test(t));
    check('plans.html shows prices and the itinerary limits', /\$6/.test(t) && /\$29/.test(t) && /Unlimited/.test(t));
    check('plans.html keeps the Stripe buy buttons live', !!doc.getElementById('buyPro')?.getAttribute('data-buy'));
    check('plans.html did not fall back to "tables missing"', !missingFallback(t));
    check('plans.html has no console errors', errors.length === 0, errors.join(' | '));
    dom.window.close();
  }

  console.log(`\n${fail === 0 ? 'ALL PAGES RENDERED' : fail + ' RENDER CHECK(S) FAILED'}  (${pass} passed, ${fail} failed)`);
  process.exitCode = fail === 0 ? 0 : 1;
  await db.close();
})().catch(e => { console.error('HARNESS ERROR:', e.stack || e.message); process.exitCode = 1; });
