/* What the browser check should see: the real migration, real rows, read back through the same
   anon view the site's script queries. Prints compact JSON on the last line.
   Run: cd qa && node live_seed.cjs                                                        */
const fs = require('fs');
const path = require('path');
const { freshDb, IDS, SEED, asAnon } = require('./db_setup.cjs');

const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const iso = v => (!v ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

(async () => {
  const db = await freshDb();
  await db.exec(SEED);
  console.log('engine:', (await db.query('select version()')).rows[0].version.split(' on ')[0]);

  const add = async (eventId, name, closes, fee) => (await db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, is_open, closes_on, event_date, booth_capacity, fee_cents,
        booth_types, questions)
     values ($1,$2,$3,true,$4,$5,12,$6,array['10x10','10x20'],'[{"label":"What do you sell?","type":"text","required":true}]'::jsonb)
     returning id, event_id, is_open, closes_on, fee_cents`,
    [eventId, IDS.org, name, closes, day(24), fee])).rows[0];

  /* an open program, and one whose deadline has passed while is_open is still true */
  const open = await add('ev-open', 'Riverside Craft Market', day(9), 3500);
  const passed = await add('ev-closed', 'Beaches Art Walk', day(-2), 2500);

  /* the anon view is exactly what apply-btn.js and apply.html read */
  await asAnon(db);
  const rows = (await db.query(
    `select event_id, is_open, opens_on, closes_on, fee_cents, event_date, event_name, booth_capacity
       from public.market_programs_public order by event_id`)).rows;

  const out = {
    /* PGlite hands back JS Dates; PostgREST sends 'YYYY-MM-DD' strings. Match the wire format. */
    programs: rows.map(r => Object.assign({}, r, {
      closes_on: iso(r.closes_on),
      event_date: iso(r.event_date),
      opens_on: iso(r.opens_on),
    })),
    inserted: { open: open.event_id, passed: passed.event_id },
    today: day(0),
  };
  console.log('programs visible to anon:', out.programs.length);
  out.programs.forEach(p => console.log('  ', p.event_id, '| is_open', p.is_open, '| closes', p.closes_on, '| fee', p.fee_cents));
  fs.mkdirSync(path.join(__dirname, 'out'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'out', 'live.json'), JSON.stringify(out, null, 2));
  console.log('LIVE_SEED_JSON ' + JSON.stringify(out));
})().catch(e => { console.error('SEED FAILED', e); process.exit(1); });
