/* Runs the real scripts/apps_tick.py against the real Postgres schema, through a tiny PostgREST subset
   that speaks only the paths the job uses. Proves the hourly automation, not a SQL imitation of it.
   Run: cd qa && node tick_test.cjs                                                     */
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const { freshDb, asService, IDS, SEED } = require('./db_setup.cjs');

const PORT = 8901;
let db, pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  -> ' + detail : ''}`); }
}
const days = (n) => new Date(Date.now() + n * 864e5).toISOString();

// ---- PostgREST subset ------------------------------------------------------
/* PGlite uses $1-style placeholders, like Postgres itself. */
function whereClause(q, start = 1) {
  const conds = [];
  const params = [];
  let i = start;
  for (const [k, v] of q) {
    if (['select', 'limit', 'on_conflict', 'order'].includes(k)) continue;
    if (v.startsWith('eq.')) { conds.push(`${k} = $${i++}`); params.push(v.slice(3)); }
    else if (v.startsWith('in.(')) {
      const list = v.slice(4, -1).split(',').map(s => s.trim().replace(/^"|"$/g, ''));
      conds.push(`${k} in (${list.map(() => '$' + i++).join(',')})`);
      params.push(...list);
    } else if (v === 'is.null') conds.push(`${k} is null`);
    else if (v === 'not.is.null') conds.push(`${k} is not null`);
    else throw new Error('unsupported filter ' + k + '=' + v);
  }
  return { sql: conds.length ? 'where ' + conds.join(' and ') : '', params, next: i };
}

async function run(table, method, q, body) {
  await asService(db);
  const cols = q.get('select') || '*';
  const limit = q.get('limit') || 1000;
  if (method === 'GET') {
    const w = whereClause(q);
    return (await db.query(`select ${cols} from public.${table} ${w.sql} limit ${limit}`, w.params)).rows;
  }
  if (method === 'PATCH') {
    const keys = Object.keys(body);
    const sets = keys.map((k, n) => `${k} = $${n + 1}`).join(', ');
    const w = whereClause(q, keys.length + 1);
    return (await db.query(`update public.${table} set ${sets} ${w.sql} returning *`,
      [...keys.map(k => body[k]), ...w.params])).rows;
  }
  if (method === 'POST') {
    const rows = Array.isArray(body) ? body : [body];
    const out = [];
    for (const r of rows) {
      const keys = Object.keys(r);
      const conflict = q.get('on_conflict');
      const tail = conflict ? `on conflict (${conflict}) do nothing` : '';
      out.push(...(await db.query(
        `insert into public.${table} (${keys.join(',')}) values (${keys.map((_, n) => '$' + (n + 1)).join(',')}) ${tail} returning *`,
        keys.map(k => r[k]))).rows);
    }
    return out;
  }
  throw new Error('method ' + method);
}

function startServer() {
  return new Promise(resolve => {
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://x');
      const table = url.pathname.replace('/rest/v1/', '');
      let raw = '';
      req.on('data', c => (raw += c));
      req.on('end', async () => {
        try {
          const body = raw ? JSON.parse(raw) : null;
          const out = await run(table, req.method, url.searchParams, body);
          res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(out));
        } catch (e) {
          console.log('  shim error:', e.message);
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: e.message }));
        }
      });
    });
    srv.listen(PORT, '127.0.0.1', () => resolve(srv));
  });
}

// ---- seed a state the job has to fix --------------------------------------
async function seed() {
  await db.exec(SEED);
  const { rows: [pLate] } = await db.query(
    `insert into public.market_programs (event_id, organizer_id, event_name, closes_on, booth_capacity, fee_cents, is_open)
     values ('ev-late', $1, 'Deadline passed market', current_date + 5, 3, 2000, true) returning id`, [IDS.org]);
  const { rows: [pOne] } = await db.query(
    `insert into public.market_programs (event_id, organizer_id, event_name, event_date, closes_on, booth_capacity, fee_cents, is_open)
     values ('ev-one', $1, 'One booth market', current_date + 3, current_date + 9, 1, 2500, true) returning id`, [IDS.org]);
  const { rows: [pOver] } = await db.query(
    `insert into public.market_programs (event_id, organizer_id, event_name, event_date, closes_on, booth_capacity, fee_cents, is_open)
     values ('ev-over', $1, 'Overbooked market', current_date + 4, current_date + 9, 1, 3000, true) returning id`, [IDS.org]);

  const mk = (pid, name, status, offer, eventDate, vendorId) => db.query(
    `insert into public.market_applications
       (program_id, event_id, business_name, contact_name, email, vendor_id, status, offer_expires_at, event_date, fee_cents)
     values ($1,'x',$2,$2,$3,$4,$5,$6,$7,2500) returning id`,
    [pid, name, name.toLowerCase().replace(/\W+/g, '.') + '@test.dev', vendorId, status, offer, eventDate]);

  // approved offer nobody paid, already past its 7 days -> must expire, freeing the only booth
  const { rows: [aExpired] } = await mk(pOne.id, 'Expired Offer', 'approved', days(-1), days(2), IDS.vendorA);
  const { rows: [aWait] } = await mk(pOne.id, 'Waiting Vendor', 'waitlisted', null, days(2), IDS.vendorC);
  // a market approved past its single booth -> the job must trim to capacity
  const { rows: [aOver1] } = await mk(pOver.id, 'Over One', 'approved', days(5), days(4), IDS.vendorB);
  const { rows: [aOver2] } = await mk(pOver.id, 'Over Two', 'approved', days(5), days(4), IDS.vendorD);
  // a submitted application waiting on the organizer
  const { rows: [aSub] } = await mk(pLate.id, 'Submitted Vendor', 'submitted', null, days(3), IDS.vendorA);
  // the deadline passes the next day, with the form still open
  await db.query('update public.market_programs set closes_on = current_date - 1 where id=$1', [pLate.id]);
  return { pLate, pOne, pOver, aExpired, aWait, aOver1, aOver2, aSub };
}

(async () => {
  db = await freshDb();
  const s = await seed();
  const srv = await startServer();
  console.log('shim up on', PORT, '| running scripts/apps_tick.py ...\n');

  const py = spawn('python3', [path.join(__dirname, '..', 'scripts', 'apps_tick.py')], {
    env: { ...process.env, SUPABASE_URL: `http://127.0.0.1:${PORT}`, SUPABASE_SERVICE_KEY: 'test-key' },
  });
  py.stdout.on('data', d => process.stdout.write('  tick| ' + String(d).replace(/\n(?!$)/g, '\n  tick| ')));
  py.stderr.on('data', d => process.stdout.write('  tick! ' + d));
  const code = await new Promise(r => py.on('close', r));
  check('the automation job exits 0', code === 0, 'exit ' + code);

  await asService(db);
  const rows = (await db.query(
    `select business_name, status from public.market_applications order by business_name`)).rows;
  console.log('\n--- applications after the hourly pass ---');
  for (const r of rows) console.log(`${r.business_name.padEnd(18)} ${r.status}`);
  const st = Object.fromEntries(rows.map(r => [r.business_name, r.status]));

  check('a program past its deadline was closed',
    (await db.query(`select is_open from public.market_programs where id=$1`, [s.pLate.id])).rows[0].is_open === false);
  check('the unclaimed 7-day offer expired', st['Expired Offer'] === 'expired', st['Expired Offer']);
  check('the freed booth went to the waitlisted vendor', st['Waiting Vendor'] === 'approved', st['Waiting Vendor']);
  check('over-capacity approvals were trimmed to one', st['Over One'] === 'approved' && st['Over Two'] === 'waitlisted',
    `${st['Over One']}/${st['Over Two']}`);
  check('the submitted application was left for the organizer', st['Submitted Vendor'] === 'submitted', st['Submitted Vendor']);

  const outbox = (await db.query(
    `select kind, count(*)::int n from public.market_outbox group by kind order by kind`)).rows;
  console.log('\n--- outbox after the pass ---');
  for (const r of outbox) console.log(`${r.kind.padEnd(22)} ${r.n}`);
  check('a booth-fee reminder was queued', outbox.some(r => r.kind === 'booth_fee_due'));
  check('a decision-waiting reminder was queued', outbox.some(r => r.kind === 'decision_waiting'));

  const runs = (await db.query('select job, changed from public.automation_runs')).rows;
  check('the pass was recorded in automation_runs', runs.length === 1 && runs[0].job === 'apps_tick',
    JSON.stringify(runs));

  srv.close();
  console.log(`\n${fail === 0 ? 'TICK TEST PASSED' : fail + ' TICK CHECK(S) FAILED'}  (${pass} passed, ${fail} failed)`);
  process.exitCode = fail === 0 ? 0 : 1;
  await db.close();
})().catch(e => { console.error('HARNESS ERROR:', e.message); process.exitCode = 1; });
