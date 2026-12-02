/* The mission's SQL scenarios, run as different members against a real Postgres (PGlite/WASM).
   Run: cd qa && node scenarios.cjs                                                 */
const { freshDb, as, asAnon, asService, asRoot, IDS, SEED, allSql } = require('./db_setup.cjs');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  -> ' + detail : ''}`); }
}
function show(title, rows) {
  console.log(`\n--- ${title} ---`);
  for (const r of rows) console.log(JSON.stringify(r));
}
async function expectError(fn) {
  try { await fn(); return null; } catch (e) { return e.message; }
}
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const today = new Date();
const days = (n) => iso(new Date(Date.now() + n * 864e5));

(async () => {
  const db = await freshDb();
  console.log('engine:', (await db.query('select version()')).rows[0].version.split(' on ')[0]);

  // the migration header says it is safe to re-run; prove it on this same database
  let rerunErr = null;
  try { for (const sql of allSql()) await db.exec(sql); }
  catch (e) { rerunErr = e.message; }
  check('every migration applies a second time without error', !rerunErr, rerunErr);

  // ---------------------------------------------------------------- seed
  await db.exec(SEED);
  const { rows: [p1] } = await db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, event_date, closes_on, booth_capacity, fee_cents,
        questions, auto_waitlist, auto_approve)
     values ('ev-1', $1, 'Riverside Craft Market', $2, $3, 1, 3500,
             '[{"label":"What do you sell?","type":"text","required":true}]'::jsonb, true, false)
     returning id, event_id, fee_cents, booth_capacity`,
    [IDS.org, days(20), days(10)]);
  const { rows: [pClosed] } = await db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, closes_on, booth_capacity, fee_cents)
     values ('ev-old', $1, 'Closed Last Week', $2, 5, 2000) returning id`,
    [IDS.org, days(-1)]);
  console.log(`seeded program ${p1.id} (capacity ${p1.booth_capacity}, fee ${p1.fee_cents})`);

  // ------------------------------------------------- 1. late application refused
  await as(db, IDS.vendorA);
  const lateErr = await expectError(() => db.query(
    `insert into public.market_applications (program_id, event_id, business_name, contact_name, email)
     values ($1, 'ev-old', 'Sunrise Soap Co', 'Ana', 'soap@sunrisesoap.test')`, [pClosed.id]));
  check('application after the deadline is refused', !!lateErr && /deadline has passed/.test(lateErr), lateErr);
  console.log('  refused with:', lateErr);

  // --------------------------------- 2. client-supplied event/fee/organizer overridden
  const { rows: [aA] } = await db.query(
    `insert into public.market_applications
       (program_id, event_id, organizer_id, vendor_id, fee_cents, status,
        business_name, contact_name, email, booth_type, answers)
     values ($1, 'ev-SPOOFED', $2, $3, 1, 'approved',
             'Sunrise Soap Co', 'Ana Rivera', 'soap@sunrisesoap.test', '10x10',
             '{"What do you sell?":"soap"}'::jsonb)
     returning id, event_id, organizer_id, vendor_id, fee_cents, status, offer_expires_at`,
    [p1.id, IDS.vendorB, IDS.vendorB]);
  show('row after a spoofed insert (event_id/organizer_id/fee/status were client-supplied)', [aA]);
  check('event_id came from the program', aA.event_id === 'ev-1', aA.event_id);
  check('organizer_id came from the program', aA.organizer_id === IDS.org, aA.organizer_id);
  check('fee_cents came from the program', aA.fee_cents === 3500, String(aA.fee_cents));
  check('vendor_id came from auth.uid()', aA.vendor_id === IDS.vendorA, aA.vendor_id);
  check("status forced to 'submitted' (no self-approval)", aA.status === 'submitted', aA.status);

  const selfApprove = await expectError(() => db.query(
    `update public.market_applications set status='approved' where id=$1`, [aA.id]));
  check('a vendor cannot approve their own application', /Only the organizer/.test(selfApprove || ''), selfApprove);

  // ------------------------------------------- 3. over-capacity approval -> waitlist
  await as(db, IDS.vendorB);
  const { rows: [aB] } = await db.query(
    `insert into public.market_applications (program_id, event_id, business_name, contact_name, email)
     values ($1, 'x', 'Clay & Co Pottery', 'Ben Okafor', 'pottery@clayandco.test')
     returning id, status`, [p1.id]);

  await as(db, IDS.org);
  const { rows: [ok] } = await db.query(
    `update public.market_applications set status='approved' where id=$1 returning id, status, offer_expires_at`, [aA.id]);
  check('first approval fits the only booth', ok.status === 'approved', ok.status);
  const { rows: [over] } = await db.query(
    `update public.market_applications set status='approved' where id=$1 returning id, status, decision_note`, [aB.id]);
  show('approvals when the single booth is already taken', [
    { applicant: 'vendor A', status: ok.status },
    { applicant: 'vendor B', status: over.status, note: over.decision_note }]);
  check('second approval lands on the waitlist instead of erroring', over.status === 'waitlisted', over.status);
  check('the waitlist place explains itself', /Booths are full/.test(over.decision_note || ''), over.decision_note);

  // ------------------------------------------------------- 4. seven-day booth hold
  const { rows: [hold] } = await db.query(
    `select extract(epoch from (offer_expires_at - now()))/86400 as days from public.market_applications where id=$1`, [aA.id]);
  check('approved booth is held exactly 7 days', hold.days > 6.9 && hold.days < 7.05, String(hold.days));

  // ------------------------------- 5a. withdrawal promotes the next waitlisted vendor
  await as(db, IDS.vendorA);
  const withdrawErr = await expectError(() => db.query(
    `update public.market_applications set status='withdrawn' where id=$1 returning id, status`, [aA.id]));
  check('the vendor can withdraw (and the promotion inside the trigger does not break it)', !withdrawErr, withdrawErr);
  await as(db, IDS.org);
  const afterWithdraw = await db.query(
    `select contact_name, status, decision_note,
            round(extract(epoch from (offer_expires_at - now()))/86400, 1) as hold_days
       from public.market_applications where program_id=$1 order by created_at`, [p1.id]);
  show('after vendor A withdrew', afterWithdraw.rows);
  const b = afterWithdraw.rows.find(r => r.contact_name === 'Ben Okafor');
  check('the waitlisted vendor was promoted automatically', b.status === 'approved', b.status);
  check('the promoted vendor got a fresh 7-day hold', b.hold_days > 6.9 && b.hold_days < 7.05, String(b.hold_days));

  // ----------------------- 5b. the approved booth holds 7 days, then expires (hourly job)
  await as(db, IDS.vendorC);
  const { rows: [aC] } = await db.query(
    `insert into public.market_applications (program_id, event_id, business_name, contact_name, email)
     values ($1, 'x', 'Waxworks Candles', 'Cara Diaz', 'candles@waxworks.test')
     returning id, status`, [p1.id]);
  await as(db, IDS.org);
  const { rows: [cWait] } = await db.query(
    `update public.market_applications set status='approved' where id=$1 returning status`, [aC.id]);
  check('third applicant waits while the booth is held', cWait.status === 'waitlisted', cWait.status);

  // the passage of time, then exactly the statement scripts/apps_tick.py runs
  await asService(db);
  await db.query(
    `update public.market_applications set offer_expires_at = now() - interval '1 day'
      where id = (select id from public.market_applications where contact_name='Ben Okafor')`);
  const { rows: expired } = await db.query(
    `update public.market_applications set status='expired'
      where status='approved' and offer_expires_at < now() and paid_at is null
      returning contact_name, status`);
  await as(db, IDS.org);
  const afterExpiry = await db.query(
    `select contact_name, status, decision_note,
            round(extract(epoch from (offer_expires_at - now()))/86400, 1) as hold_days
       from public.market_applications where program_id=$1 order by created_at`, [p1.id]);
  show('after 8 days: the offer expired and the waitlist moved', afterExpiry.rows);
  check('the unclaimed offer expired', expired.some(r => r.contact_name === 'Ben Okafor'), JSON.stringify(expired));
  const c = afterExpiry.rows.find(r => r.contact_name === 'Cara Diaz');
  check('the next waitlisted vendor took the freed booth', c.status === 'approved', c.status);

  // ------------------------------------------------------- 6. desk revenue totals
  const { rows: [paid] } = await db.query(
    `update public.market_applications set status='attended' where status='approved' returning contact_name, status, paid_at, fee_cents`);
  const deskRow = (await db.query(
    `select count(*) filter (where status in ('approved','attended'))::int as approved,
            coalesce(sum(fee_cents) filter (where status in ('approved','attended')),0)::int as committed_cents,
            count(*) filter (where status='attended')::int as paid_count,
            coalesce(sum(fee_cents) filter (where status='attended'),0)::int as collected_cents
       from public.market_applications where organizer_id=$1`, [IDS.org])).rows[0];
  console.log('\n--- desk numbers (same rules as desk.js Money tab) ---');
  console.log(JSON.stringify(deskRow));
  console.log('marked paid:', JSON.stringify({ who: paid.contact_name, status: paid.status, paid_at: !!paid.paid_at }));
  check('paid total equals attended rows x booth fee',
    deskRow.collected_cents === deskRow.paid_count * p1.fee_cents && deskRow.paid_count === 1,
    JSON.stringify(deskRow));
  check('committed total equals (approved + attended) x booth fee',
    deskRow.committed_cents === deskRow.approved * p1.fee_cents, JSON.stringify(deskRow));
  check("marking paid stamped paid_at", !!paid.paid_at);

  // --------------------------------------------------- 7. booth fee collection
  await asService(db);
  const { rows: [pfee] } = await db.query(
    `insert into public.market_programs (event_id, organizer_id, event_name, closes_on, fee_cents, is_open)
     values ('ev-fee', $1, 'Fee Market', $2, 4500, true) returning id, fee_cents`,
    [IDS.org, days(15)]);
  const { rows: [afee] } = await db.query(
    `insert into public.market_applications (program_id, event_id, vendor_id, organizer_id, fee_cents, status,
       business_name, contact_name, email)
     values ($1, 'ev-fee', $2, $3, 4500, 'approved', 'Sunrise Soap Co', 'Ana', 'soap@sunrisesoap.test')
     returning id`,
    [pfee.id, IDS.vendorA, IDS.org]);
  const { rows: [apend] } = await db.query(
    `insert into public.market_applications (program_id, event_id, vendor_id, organizer_id, fee_cents, status,
       business_name, contact_name, email)
     values ($1, 'ev-fee', $2, $3, 4500, 'submitted', 'Clay & Co', 'Ben', 'pottery@clayandco.test')
     returning id`,
    [pfee.id, IDS.vendorB, IDS.org]);

  await as(db, IDS.vendorB);
  const notMine = await expectError(() => db.query(`select public.booth_fee_claim($1,'square','x')`, [afee.id]));
  check('a vendor cannot record a payment on somebody else’s application',
    /not yours/.test(notMine || ''), notMine);
  const notApproved = await expectError(() => db.query(`select public.booth_fee_claim($1,'cash',null)`, [apend.id]));
  check('a payment can only be recorded after the booth is approved',
    /has not approved/.test(notApproved || ''), notApproved);

  await as(db, IDS.vendorA);
  const { rows: [claim] } = await db.query(`select public.booth_fee_claim($1,'square','SQ-4471') as r`, [afee.id]);
  check('the approved vendor records the fee, at the program’s amount',
    claim.r.status === 'claimed' && claim.r.amount_cents === 4500, JSON.stringify(claim.r));
  const { rows: [claim2] } = await db.query(`select public.booth_fee_claim($1,'venmo','@sunrise') as r`, [afee.id]);
  const { rows: count1 } = await db.query(`select count(*)::int n from public.booth_payments where application_id=$1`, [afee.id]);
  check('recording again updates the same record instead of stacking a second one',
    claim2.r.status === 'claimed' && claim2.r.reference === '@sunrise' && count1[0].n === 1, JSON.stringify(count1[0]));
  const selfConfirm = await expectError(() => db.query(`select public.booth_fee_confirm($1,true)`, [claim.r.id]));
  check('the vendor cannot confirm their own payment', /Only the organizer/.test(selfConfirm || ''), selfConfirm);
  const direct = await expectError(() => db.query(
    `insert into public.booth_payments (application_id, program_id, event_id, organizer_id, vendor_id, amount_cents)
     values ($1,$2,'ev-fee',$3,$4,1)`, [apend.id, pfee.id, IDS.org, IDS.vendorA]));
  check('booth payments can only be written by the two functions', /row-level security/.test(direct || ''), direct);
  const minePays = (await db.query('select vendor_id, amount_cents, status from public.booth_payments')).rows;
  check('a vendor reads only their own booth payment',
    minePays.length === 1 && minePays[0].vendor_id === IDS.vendorA, JSON.stringify(minePays));

  await as(db, IDS.org);
  const { rows: [conf] } = await db.query(`select public.booth_fee_confirm($1,true) as r`, [claim.r.id]);
  const { rows: [paidRow] } = await db.query('select paid_at from public.market_applications where id=$1', [afee.id]);
  check('the organizer confirms the payment and the application is stamped paid',
    conf.r.status === 'confirmed' && !!paidRow.paid_at, JSON.stringify({ conf: conf.r.status, paid: !!paidRow.paid_at }));
  const orgPays = (await db.query('select count(*)::int n from public.booth_payments')).rows[0].n;
  check('the organizer reads the payments sent to their markets', orgPays === 1, String(orgPays));
  await as(db, IDS.vendorA);
  const { rows: [reclaim] } = await db.query(`select public.booth_fee_claim($1,'venmo','again') as r`, [afee.id]);
  check('a confirmed payment stays confirmed when the vendor edits the reference',
    reclaim.r.status === 'confirmed' && reclaim.r.reference === 'again', JSON.stringify(reclaim.r));
  await as(db, IDS.org);
  const { rows: [rej] } = await db.query(`select public.booth_fee_confirm($1,false) as r`, [claim.r.id]);
  const { rows: [unpaid] } = await db.query('select paid_at from public.market_applications where id=$1', [afee.id]);
  check('“not received” clears paid_at so the desk stops counting it',
    rej.r.status === 'disputed' && !unpaid.paid_at, JSON.stringify({ st: rej.r.status, paid: !!unpaid.paid_at }));
  const tamper = await db.query(`update public.booth_payments set amount_cents = 1 where id=$1 returning id`, [claim.r.id]);
  const { rows: [amt] } = await db.query('select amount_cents from public.booth_payments where id=$1', [claim.r.id]);
  check('the fee amount cannot be edited by hand (the application owns it)',
    tamper.rows.length === 0 && amt.amount_cents === 4500, JSON.stringify({ rows: tamper.rows.length, amount: amt.amount_cents }));
  await asAnon(db);
  const anonPays = (await db.query('select * from public.booth_payments')).rows;
  check('logged-out visitors read no booth payments', anonPays.length === 0, String(anonPays.length));
  /* this block's market and its two applications are scaffolding: remove them so the RLS counts
     below still describe the seeded season (the payment cascades with the application) */
  await asService(db);
  await db.query('delete from public.market_programs where id=$1', [pfee.id]);

  // ------------------------------------------------------------------ RLS
  await as(db, IDS.vendorA);
  const mine = (await db.query('select vendor_id from public.market_applications')).rows;
  check('a vendor only ever reads their own applications', mine.length === 1 && mine[0].vendor_id === IDS.vendorA,
    JSON.stringify(mine));
  await as(db, IDS.org);
  const forOrg = (await db.query('select count(*)::int n from public.market_applications')).rows[0].n;
  check('the organizer reads every application sent to them', forOrg === 3, String(forOrg));
  await as(db, IDS.vendorB);
  const outboxMine = (await db.query('select user_id from public.market_outbox')).rows;
  check('a member only reads their own notifications',
    outboxMine.every(r => r.user_id === IDS.vendorB) && outboxMine.length > 0, JSON.stringify(outboxMine.length));
  await asAnon(db);
  const anonApps = (await db.query('select * from public.market_applications')).rows;
  check('logged-out visitors read no application rows', anonApps.length === 0, String(anonApps.length));
  const anonProg = (await db.query('select * from public.market_programs')).rows;
  check('logged-out visitors read no program rows', anonProg.length === 0, String(anonProg.length));
  const anonView = (await db.query('select event_name, fee_cents from public.market_programs_public')).rows;
  check('logged-out visitors DO get the public form projection',
    anonView.length >= 1 && anonView.some(r => r.event_name === 'Riverside Craft Market'), JSON.stringify(anonView));

  // ------------------------------------------------- itinerary + plan gating
  await as(db, IDS.vendorD);   // free plan
  const { rows: [trip] } = await db.query(
    `insert into public.itineraries (owner_id, name) values ($1,'Fall season') returning id`, [IDS.vendorD]);
  const secondTrip = await expectError(() => db.query(
    `insert into public.itineraries (owner_id, name) values ($1,'Second')`, [IDS.vendorD]));
  check('free plan keeps one itinerary', /free plan keeps one itinerary/.test(secondTrip || ''), secondTrip);
  const shareErr = await expectError(() => db.query(
    `update public.itineraries set is_public=true where id=$1`, [trip.id]));
  check('free plan cannot publish a share link', /part of Vendor Pro/.test(shareErr || ''), shareErr);
  for (let i = 1; i <= 3; i++) {
    await db.query(`insert into public.itinerary_stops (itinerary_id, owner_id, title, on_date, fee_cents)
      values ($1,$2,$3,$4,$5)`, [trip.id, IDS.vendorD, 'Stop ' + i, days(10 + i), 2500]);
  }
  const fourth = await expectError(() => db.query(
    `insert into public.itinerary_stops (itinerary_id, owner_id, title, on_date)
     values ($1,$2,'Stop 4',$3)`, [trip.id, IDS.vendorD, days(20)]));
  check('free plan stops at three stops', /three itinerary stops/.test(fourth || ''), fourth);

  await as(db, IDS.pro);       // Vendor Pro
  const { rows: [proTrip] } = await db.query(
    `insert into public.itineraries (owner_id, name, is_public) values ($1,'Spring season',true)
     returning id, is_public, share_slug`, [IDS.pro]);
  check('Vendor Pro publishes a share link with a slug',
    proTrip.is_public === true && /^[a-z0-9_]{20}$/.test(proTrip.share_slug || ''), JSON.stringify(proTrip));
  await db.query(`insert into public.itinerary_stops (itinerary_id, owner_id, title, on_date, city, fee_cents, status)
    values ($1,$2,'Downtown Market',$3,'Jacksonville',3000,'paid'),
           ($1,$2,'Riverside Night Market',$3,'Jacksonville',2500,'confirmed')`,
    [proTrip.id, IDS.pro, days(5)]);
  const secondProTrip = await db.query(
    `insert into public.itineraries (owner_id, name) values ($1,'Holiday markets') returning id`, [IDS.pro]);
  const proTrips = (await db.query('select count(*)::int n from public.itineraries')).rows[0].n;
  check('Vendor Pro is not capped at one itinerary', secondProTrip.rows.length === 1 && proTrips === 2, String(proTrips));
  await asAnon(db);
  const shared = (await db.query('select title, city, on_date, status from public.itinerary_public where share_slug=$1',
    [proTrip.share_slug])).rows;
  check('the shared itinerary is readable without an account', shared.length === 2, JSON.stringify(shared));

  // -------------------------------------------------------------- outbox check
  await asRoot(db);
  const outbox = (await db.query(
    `select kind, count(*)::int n from public.market_outbox group by kind order by kind`)).rows;
  console.log('\n--- notifications written by the triggers ---');
  for (const r of outbox) console.log(`${r.kind}: ${r.n}`);
  check('decisions wrote notifications', outbox.some(r => r.kind === 'application_waitlisted') &&
    outbox.some(r => r.kind === 'application_approved') && outbox.some(r => r.kind === 'application_expired'),
    JSON.stringify(outbox));

  // ------------------------------------------------- batch apply: one pass, many markets
  await asRoot(db);
  const { rows: [bOpen] } = await db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, closes_on, booth_capacity, fee_cents, booth_types)
     values ('ev-b1',$1,'Bartram Park Market',$2,0,2500,array['10x10','10x20']) returning id`,
    [IDS.org, days(9)]);
  const { rows: [bAuto] } = await db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, closes_on, booth_capacity, fee_cents, booth_types, auto_approve)
     values ('ev-b2',$1,'Mandarin Night Market',$2,1,4000,array['10x20'],true) returning id`,
    [IDS.org, days(9)]);
  const { rows: [bAsk] } = await db.query(
    `insert into public.market_programs
       (event_id, organizer_id, event_name, closes_on, fee_cents, booth_types, questions)
     values ('ev-b3',$1,'Riverside Makers Fair',$2,1500,array['10x10','10x20','other'],
             '[{"label":"What do you sell?","type":"text","required":true},{"label":"Note to staff","type":"text"}]'::jsonb)
     returning id`,
    [IDS.org, days(9)]);
  const { rows: [bClosed] } = await db.query(
    `insert into public.market_programs (event_id, organizer_id, event_name, closes_on, fee_cents)
     values ('ev-b4',$1,'Closed Yesterday',$2,1000) returning id`,
    [IDS.org, days(-1)]);
  const { rows: [bTiny] } = await db.query(
    `insert into public.market_programs (event_id, organizer_id, event_name, closes_on, fee_cents, booth_types)
     values ('ev-b5',$1,'Tiny Booth Only',$2,900,array['8x8']) returning id`,
    [IDS.org, days(9)]);

  // one market's blank answer refuses that market only, and names the question
  await as(db, IDS.vendorC);
  const { rows: [blank] } = await db.query(
    `select public.apply_batch(array[$1]::uuid[], '{}'::jsonb, '{}'::jsonb, null) as r`, [bAsk.id]);
  check('a blank required answer refuses only that market, naming the question',
    blank.r[0].ok === false && /needs an answer to "What do you sell\?"/.test(blank.r[0].error || ''),
    JSON.stringify(blank.r));

  // a booth the market does not sell is refused rather than stored as given
  const { rows: [wrongBooth] } = await db.query(
    `select public.apply_batch(array[$1]::uuid[], jsonb_build_object($1::text,'16x16'), '{}'::jsonb, null) as r`,
    [bTiny.id]);
  check('a booth the market does not sell is refused, not stored',
    wrongBooth.r[0].ok === false && /does not offer a "16x16" booth/.test(wrongBooth.r[0].error || ''),
    JSON.stringify(wrongBooth.r));
  const { rows: [rightBooth] } = await db.query(
    `select public.apply_batch(array[$1,$1]::uuid[], jsonb_build_object($1::text,'8x8'), '{}'::jsonb, null) as r`,
    [bTiny.id]);
  check('the booth the market does sell is accepted, and a repeated id is one market',
    rightBooth.r.length === 1 && rightBooth.r[0].ok === true && rightBooth.r[0].booth_type === '8x8',
    JSON.stringify(rightBooth.r));

  // ---- the county pass: a question answered once, a booth picked per market
  await as(db, IDS.vendorD);
  const { rows: [batch] } = await db.query(
    `select public.apply_batch(array[$1,$2,$3,$4]::uuid[],
       jsonb_build_object($1::text,'10x20') || jsonb_build_object($2::text,'10x20') || jsonb_build_object($3::text,'10x10'),
       '{"What do you sell?":"handmade soap"}'::jsonb, 'I have my own tent') as r`,
    [bOpen.id, bAuto.id, bAsk.id, bClosed.id]);
  const res = Object.fromEntries((batch.r || []).map(x => [x.program_id, x]));
  check('batch apply answers once per market', (batch.r || []).length === 4, JSON.stringify(batch.r));
  check('every open market in the pass is accepted', [bOpen, bAuto, bAsk].every(m => res[m.id]?.ok === true),
    JSON.stringify(batch.r.map(x => [x.event_name, x.ok, x.error])));
  check('auto-approve still decides inside a batch', res[bAuto.id]?.status === 'approved',
    JSON.stringify(res[bAuto.id]));
  check('a market that requires an answer gets it in the pass',
    res[bAsk.id]?.status === 'submitted' && res[bAsk.id].answers['What do you sell?'] === 'handmade soap',
    JSON.stringify(res[bAsk.id]));
  check('the chosen booth is stored per market',
    res[bOpen.id]?.booth_type === '10x20' && res[bAuto.id]?.booth_type === '10x20' && res[bAsk.id]?.booth_type === '10x10',
    JSON.stringify([res[bOpen.id]?.booth_type, res[bAuto.id]?.booth_type, res[bAsk.id]?.booth_type]));
  check('a closed market is reported, not thrown', res[bClosed.id]?.ok === false &&
    /deadline has passed/.test(res[bClosed.id].error || ''), JSON.stringify(res[bClosed.id]));

  const { rows: batchRows } = await db.query(
    `select program_id, event_id, vendor_id, fee_cents, business_name, email, booth_type, kit, answers
       from public.market_applications where vendor_id=$1 order by event_id`, [IDS.vendorD]);
  check('the batch wrote one row per accepted market', batchRows.length === 3, String(batchRows.length));
  check('every batch row belongs to the signed-in vendor', batchRows.every(r => r.vendor_id === IDS.vendorD));
  check('each fee came from its program, not the browser',
    batchRows.find(r => r.program_id === bAuto.id)?.fee_cents === 4000,
    JSON.stringify(batchRows.map(r => r.fee_cents)));
  check('the apply kit filled every application',
    batchRows.every(r => r.business_name === 'Old Grove Jams' && r.email === 'jams@oldgrove.test'),
    JSON.stringify(batchRows.map(r => [r.business_name, r.email])));
  check('the kit snapshot never carries the vendor id',
    batchRows.every(r => r.kit && !('user_id' in r.kit)), JSON.stringify(batchRows[0]?.kit));
  check('the shared note rides along once',
    batchRows.every(r => r.answers && r.answers.Notes === 'I have my own tent'),
    JSON.stringify(batchRows.map(r => r.answers)));
  check('a market that did not ask keeps only the note',
    !('What do you sell?' in (batchRows.find(r => r.program_id === bOpen.id)?.answers || {})),
    JSON.stringify(batchRows.find(r => r.program_id === bOpen.id)?.answers));
  check('the booth choice is persisted per market',
    batchRows.find(r => r.program_id === bOpen.id)?.booth_type === '10x20' &&
    batchRows.find(r => r.program_id === bAsk.id)?.booth_type === '10x10',
    JSON.stringify(batchRows.map(r => [r.event_id, r.booth_type])));

  const { rows: [again] } = await db.query(
    `select public.apply_batch(array[$1]::uuid[], '{}'::jsonb, '{}'::jsonb, null) as r`, [bOpen.id]);
  check('a second pass reports "already applied" instead of erroring',
    again.r[0].ok === false && /already applied/i.test(again.r[0].error || ''), JSON.stringify(again.r));

  // ---- the cap
  await asRoot(db);
  await db.query(
    `insert into public.market_programs (event_id, organizer_id, event_name, closes_on, fee_cents)
     select 'cap-' || g, $1, 'Cap ' || g, $2, 100 from generate_series(1, 26) g`, [IDS.org, days(9)]);
  // a vendor cannot read market_programs (only the organizer can), so pick the ids as the owner
  const { rows: [capIds] } = await db.query(
    `select array_agg(id) as ids from public.market_programs where event_id like 'cap-%'`);
  await as(db, IDS.vendorC);
  const tooMany = await expectError(() => db.query(
    `select public.apply_batch((select array_agg(x::uuid) from jsonb_array_elements_text($1::jsonb) x),
       '{}'::jsonb, '{}'::jsonb, null) as r`, [JSON.stringify(capIds.ids)]));
  check('a pass is capped at 25 markets', /25 markets at a time/.test(tooMany || ''), tooMany);

  await asAnon(db);
  const anonBatch = await expectError(() => db.query(
    `select public.apply_batch(array[$1]::uuid[], '{}'::jsonb, '{}'::jsonb, null) as r`, [bOpen.id]));
  check('logged-out visitors cannot use batch apply', !!anonBatch, anonBatch);

  console.log(`\n${fail === 0 ? 'ALL SCENARIOS PASSED' : fail + ' SCENARIO(S) FAILED'}  (${pass} passed, ${fail} failed)`);
  process.exitCode = fail === 0 ? 0 : 1;
})().catch(e => { console.error('\nHARNESS ERROR:', e.message); process.exitCode = 1; });
