/* The running site for the browser check: the repo's own files, untouched, plus a PostgREST-shaped
   /rest/v1 that answers from the real migration in PGlite. Only one thing is changed at serve time —
   auth-config.js gets JVE_SB pointing at this origin, because the project's program tables are not
   deployed yet. qa/ is git-ignored; nothing here ships.
   Run: cd qa && node live_server.cjs   (PORT=3000 by default)                              */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { freshDb, as, asAnon, asRoot, IDS, SEED } = require('./db_setup.cjs');
const FULFILL = require('../stripe-fulfill.js');
/* the webhook signing secret is configuration only; the harness never ships one */
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 3000);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8', '.ics': 'text/calendar', '.rss': 'application/rss+xml',
};
const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const iso = v => (!v ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

/* the four markets the funnel is checked against */
const LISTINGS = [
  { id: 'ev-open', name: 'Riverside Craft Market', dates: [day(19)], deadline: day(9), city: 'Jacksonville', county: 'Duval', venue: 'Riverside Park', fee: '$35 booth', fee_bucket: 'under50', apply: 'https://riverside.example/apply-vendors', organizer: 'Riverside Events', verified: true, category: 'craft fair' },
  { id: 'ev-closed', name: 'Beaches Art Walk', dates: [day(24)], deadline: day(-2), city: 'Jacksonville Beach', county: 'Duval', venue: 'Beach Blvd', fee: '$25 booth', fee_bucket: 'under50', apply: 'https://beaches.example/vendors', organizer: 'Beaches Art Walk', verified: true, category: 'art walk' },
  { id: 'ev-none', name: 'Springfield Holiday Bazaar', dates: [day(26)], deadline: day(16), city: 'Jacksonville', county: 'Duval', venue: 'Main St', fee: 'Free', fee_bucket: 'free', organizer: 'Springfield Merchants', verified: true, category: 'holiday market' },
  { id: 'ev-locked', name: 'Locked teaser market', dates: [day(27)], deadline: day(11), city: 'Jacksonville', county: 'Duval', fee: 'Fee not listed', fee_bucket: 'unknown', locked: true },
];

let db;

async function boot() {
  db = await freshDb();
  await db.exec(SEED);
  const add = (eventId, name, closes, fee) => db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, is_open, closes_on, event_date, booth_capacity, fee_cents,
        booth_types, questions)
     values ($1,$2,$3,true,$4,$5,12,$6,array['10x10','10x20'],
             '[{"label":"What do you sell?","type":"text","required":true}]'::jsonb)`,
    [eventId, IDS.org, name, closes, day(24), fee]);
  await add('ev-open', 'Riverside Craft Market', day(9), 3500);      /* open */
  /* a second organizer with a program on the same market: the count must stay 1, not 2 */
  await db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, is_open, closes_on, event_date, booth_capacity, fee_cents)
     values ('ev-open', $1, 'Riverside Craft Market (co-host)', true, $2, $3, 6, 4000)`,
    [IDS.vendorB, day(12), day(24)]);
  await add('ev-closed', 'Beaches Art Walk', day(-2), 2500);         /* deadline passed, flag still true */
  /* a listing that exists on the real county pages (fl/clay-county.html): the same read chips its row */
  await add('fl-0013', 'Green Cove Springs Holiday Market', day(14), 4000);
  console.log('database ready:', (await db.query('select version()')).rows[0].version.split(' on ')[0]);
}

function json(res, body, status) {
  const s = JSON.stringify(body);
  res.writeHead(status || 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-range': Array.isArray(body) ? '0-' + Math.max(0, body.length - 1) + '/' + body.length : '*' });
  res.end(s);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 1e6) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* the paid-placement document, exactly as the pages read it through get_site */
async function paidDoc() {
  await asRoot(db);
  const r = await db.query(`select doc from public.site_data where key = 'paid'`);
  return r.rows.length ? r.rows[0].doc : null;
}

/* POST /stripe/webhook — signature first, then the exactly-once guard, then the rows the gates read. */
async function stripeWebhook(req, res) {
  if (!WEBHOOK_SECRET) return json(res, { error: 'webhook not configured: set STRIPE_WEBHOOK_SECRET' }, 503);
  const raw = await readBody(req);
  const sig = req.headers['stripe-signature'];
  const check = FULFILL.verifySignature(raw, sig, WEBHOOK_SECRET);
  if (!check.ok) {
    console.log('stripe webhook rejected:', check.reason);
    return json(res, { error: 'invalid signature' }, 400);
  }
  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch (_) { return json(res, { error: 'bad payload' }, 400); }
  if (!event || typeof event.id !== 'string' || typeof event.type !== 'string') {
    return json(res, { error: 'bad event' }, 400);
  }
  try {
    const out = await FULFILL.handleEvent(db, event, { asRoot: () => asRoot(db) });
    console.log('stripe webhook', event.type, event.id, out.status, out.tier || '', out.reason || '');
    if (out.status === 'duplicate') return json(res, { received: true, duplicate: true, event_id: event.id }, 200);
    if (out.status === 'stale') return json(res, Object.assign({ received: true, stale: true }, out), 200);
    /* dead = this delivery can never succeed; 200 is what tells Stripe to stop redelivering it */
    if (out.status === 'dead') return json(res, Object.assign({ received: true, dead: true }, out), 200);
    return json(res, Object.assign({ received: true }, out), 200);
  } catch (e) {
    console.log('stripe webhook failed:', e.message);
    return json(res, { error: 'could not apply event' }, 500);
  }
}

async function rest(req, res, pathname, query) {
  if (pathname === '/rest/v1/rpc/get_site') {
    return json(res, { events: { events: LISTINGS }, access: 'full', paid: await paidDoc(), profiles: null });
  }
  /* the member's tiers, read the way jve_has_tier() reads them and for the member the caller claims */
  if (pathname === '/rest/v1/rpc/my_tiers') {
    const uid = String(req.headers['x-jve-uid'] || '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uid)) return json(res, []);
    try {
      await as(db, uid);
      const r = await db.query(
        `select tier from public.memberships
          where user_id = auth.uid() and status = 'active'
            and ("until" is null or "until" >= current_date)
            and (starts_on is null or starts_on <= current_date)`);
      return json(res, r.rows.map(x => x.tier));
    } finally { await asRoot(db); }
  }
  /* harness introspection for the checks: what the member's plan and placements really are right now */
  if (pathname === '/jve/state') {
    const uid = String(query.get('uid') || '');
    await asRoot(db);
    const mem = /^[0-9a-f-]{36}$/i.test(uid)
      ? (await db.query(`select tier, status, "until", stripe_subscription_id from public.memberships where user_id = $1 order by id`, [uid])).rows
      : [];
    const evts = (await db.query(`select count(*)::int as n from public.stripe_events`)).rows[0].n;
    const events = (await db.query(
      `select event_id, type, status, attempts, failure_kind, last_error, event_created
         from public.stripe_events order by received_at, event_id`)).rows;
    return json(res, {
      memberships: mem.map(m => Object.assign({}, m, { until: iso(m.until) })),
      paid: await paidDoc(), events_seen: evts, events
    });
  }
  if (pathname === '/rest/v1/market_programs_public') {
    const ev = query.get('event_id') || '';
    const wanted = /^eq\./.test(ev) ? ev.slice(3) : null;
    await asAnon(db);
    const rows = (await db.query(
      `select id, event_id, event_name, is_open, opens_on, closes_on, event_date, booth_capacity,
              fee_cents, booth_types, questions, instructions, organizer_name
         from public.market_programs_public
        where ($1::text is null or event_id = $1)
        order by event_id`, [wanted])).rows.map(r => Object.assign({}, r, {
      closes_on: iso(r.closes_on), opens_on: iso(r.opens_on), event_date: iso(r.event_date),
    }));
    return json(res, rows);
  }
  return json(res, []);
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    if (u.pathname.startsWith('/rest/v1/')) {
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS' }); return res.end(); }
      return await rest(req, res, u.pathname, u.searchParams);
    }
    if (u.pathname === '/stripe/webhook') {
      /* a host's health check can see whether the endpoint is configured, without sending an event */
      if (req.method === 'GET' || req.method === 'HEAD') {
        return json(res, { ok: !!WEBHOOK_SECRET, endpoint: 'stripe-webhook', configured: !!WEBHOOK_SECRET },
          WEBHOOK_SECRET ? 200 : 503);
      }
      if (req.method !== 'POST') return json(res, { error: 'POST only' }, 405);
      return await stripeWebhook(req, res);
    }
    if (u.pathname === '/jve/state') {
      return await rest(req, res, u.pathname, u.searchParams);
    }
    let rel = decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname);
    if (rel.indexOf('..') > -1) { res.writeHead(400); return res.end('bad path'); }
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found');
    }
    let body = fs.readFileSync(file);
    if (rel === '/auth-config.js') {
      /* point the publishable client at this origin so the site's real scripts talk to the shim */
      body = Buffer.concat([body, Buffer.from('\nwindow.JVE_SB={url:location.origin,key:"local-check"};\n')]);
    }
    if (rel.endsWith('.html')) {
      /* a different URL for the config, or a browser's cached copy from the live site wins */
      body = Buffer.from(body.toString('utf8').replace(/auth-config\.js\?v=au1/g, 'auth-config.js?v=local3'));
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('harness error: ' + e.message);
  }
});

boot().then(() => server.listen(PORT, '0.0.0.0', () => console.log('live site on http://0.0.0.0:' + PORT))).catch(e => { console.error('BOOT FAILED', e); process.exit(1); });
