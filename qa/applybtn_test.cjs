/* apply-btn.js: does the listing's Apply button become the site's own one-form application exactly
   when the market has an open program?  Run: cd qa && node applybtn_test.cjs                     */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'apply-btn.js'), 'utf8');
let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}
const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

function card(id, kind) {
  const button = kind === 'link'
    ? '<a class="xapply" href="https://organizer.example/apply" target="_blank" rel="noopener" aria-label="Apply: Market (opens organizer page)">Apply<svg class="ico sm" aria-hidden="true"><use href="#i-ext"/></svg></a>'
    : '<button class="xapply ghost" type="button" data-id="' + id + '">Details</button>';
  return '<article class="xc"' + (id ? ' data-apply-event="' + id + '"' : '') + '>' +
    '<h3>' + (id || 'locked') + ' market</h3><div class="xf"><div class="xt"></div>' + button + '</div></article>';
}

const HTML = '<!doctype html><body>' +
  card('ev-open', 'link') + card('ev-closed', 'link') + card('ev-details', 'details') + card('', 'details') +
  /* app.js fills this in per event (href, label, marker) each time the sheet opens */
  '<a class="btn" id="shApply" href="#" target="_blank" rel="noopener" aria-disabled="true" tabindex="-1" data-apply-event="ev-open">' +
  'Apply / vendor info <svg class="ico sm"><use href="#i-ext"/></svg></a>' +
  /* county pages (fl/<county>-county.html): public teasers, no Apply button, only the chip */
  '<ul><li class="ar-row"><a href="/#e=ev-open"><span class="ar-t"><span>Free to vend</span></span></a></li>' +
  '<li class="ar-row"><a href="/#e=ev-closed"><span class="ar-t"><span>Fee $25</span></span></a></li></ul></body>';

const OPEN = { data: [
  { event_id: 'ev-open', is_open: true, opens_on: day(-5), closes_on: day(9), fee_cents: 3500, event_date: day(20) },
  { event_id: 'ev-closed', is_open: true, closes_on: day(-1), fee_cents: 2500, event_date: day(5) },
  { event_id: 'ev-details', is_open: true, closes_on: null, fee_cents: 0, event_date: day(30) },
], error: null };

async function mount(response, opts) {
  opts = opts || {};
  const dom = new JSDOM(HTML, { runScripts: 'outside-only', url: 'https://jaxvendorevents.com/index.html' });
  const win = dom.window;
  if (!opts.noClient) {
    win.JVE_AUTH = { sb: { from: () => ({ select: () => ({ eq: () => Promise.resolve(response) }) }) } };
  }
  win.__announced = 0;
  win.document.addEventListener('jve:programs', () => { win.__announced++; });
  win.eval(SRC);
  await new Promise(r => setTimeout(r, 200));
  const doc = win.document, q = s => doc.querySelector(s);
  const byId = id => doc.querySelector('[data-apply-event="' + id + '"]');
  return { win, doc, q, byId };
}

(async () => {
  /* ---- the happy path: an open program takes over the button ---- */
  {
    const { doc, byId } = await mount(OPEN);
    const a = byId('ev-open').querySelector('a.xapply');
    check('open program: the card Apply button points at our own form',
      /\/apply\.html\?e=ev-open$/.test(a.getAttribute('href')), a.getAttribute('href'));
    check('open program: it no longer opens a new tab',
      !a.hasAttribute('target') && !a.hasAttribute('rel'));
    check('open program: the icon stops saying "external site"',
      a.querySelector('use').getAttribute('href') === '#i-arrow', a.querySelector('use').getAttribute('href'));
    check('open program: the button says when applications close',
      /close .*9|close \w+ \d+/.test(a.getAttribute('title') || ''), a.getAttribute('title'));

    const closed = byId('ev-closed').querySelector('a.xapply');
    check('a program whose deadline passed leaves the organizer link alone',
      closed.getAttribute('href') === 'https://organizer.example/apply' && closed.hasAttribute('target'),
      closed.getAttribute('href'));

    const details = byId('ev-details');
    const made = details.querySelector('a.xapply');
    check('no organizer link + open program: an Apply button is added and Details is kept',
      !!made && /\/apply\.html\?e=ev-details$/.test(made.getAttribute('href')) &&
      !!details.querySelector('button.xapply'), made && made.getAttribute('href'));

    const locked = doc.querySelectorAll('article.xc')[3];
    check('a locked teaser card gets no Apply button',
      !locked.hasAttribute('data-apply-event') && !locked.querySelector('a.xapply'));

    const sheet = doc.getElementById('shApply');
    check('the detail sheet button opens the form on this site',
      /\/apply\.html\?e=ev-open$/.test(sheet.getAttribute('href')) && !sheet.hasAttribute('attr-disabled'),
      sheet.getAttribute('href'));
    check('the sheet button is made usable when the program exists',
      !sheet.hasAttribute('tabindex') && !sheet.hasAttribute('aria-disabled') &&
      /^Apply /.test(sheet.textContent.trim()), sheet.textContent.trim());

    /* the listings re-render constantly; a second pass must not add a second button */
    await new Promise(r => setTimeout(r, 120));
    check('decorating twice does not duplicate the button',
      doc.querySelectorAll('#shApply').length === 1 && byId('ev-details').querySelectorAll('a.xapply').length === 1);
    const aria = byId('ev-open').querySelector('a.xapply').getAttribute('aria-label');
    check('a successful read announces itself so the listing can draw its chip',
      (await mount(OPEN)).win.__announced >= 1);
    check('re-decorating does not stack the aria suffix',
      (aria.match(/one form on this site/g) || []).length === 1, aria);

    /* ---- the same read drives the chip on the county/city pages ---- */
    const openRow = doc.querySelector('a[href="/#e=ev-open"]'), closedRow = doc.querySelector('a[href="/#e=ev-closed"]');
    check('a county page row for an open market gets the availability chip',
      !!openRow.querySelector('.ar-open') && /Applications open/.test(openRow.textContent), openRow.textContent);
    check('a county page row whose deadline passed gets no chip',
      !closedRow.querySelector('.ar-open'));
    await new Promise(r => setTimeout(r, 140));
    check('the county page chip is not duplicated by a later pass',
      openRow.querySelectorAll('.ar-open').length === 1 && openRow.querySelector('.ar-t').children.length === 2);
  }

  /* ---- live updates: a program closing at noon reaches an open tab / county page ---- */
  {
    const dom = new JSDOM(HTML, { runScripts: 'outside-only', url: 'https://jaxvendorevents.com/index.html' });
    const win = dom.window;
    let resp = OPEN, onChange = null, channels = 0;
    win.JVE_AUTH = { sb: {
      from: () => ({ select: () => ({ eq: () => Promise.resolve(resp) }) }),
      channel: () => { channels++; const ch = { on: (evt, cfg, cb) => { onChange = cb; return ch; }, subscribe: () => ch }; return ch; },
    } };
    let announced = 0;
    win.document.addEventListener('jve:programs', () => announced++);
    win.eval(SRC);
    await new Promise(r => setTimeout(r, 260));
    check('an open tab listens for program changes on the realtime channel', channels === 1 && !!onChange, 'channels=' + channels);
    /* the organizer closes every program: the server pushes the change, the tab re-reads the view */
    resp = { data: [{ event_id: 'ev-open', is_open: false, closes_on: day(9), fee_cents: 3500 }], error: null };
    if (onChange) onChange();
    await new Promise(r => setTimeout(r, 1500));
    check('a pushed change re-reads the map and announces it, with no reload',
      announced >= 2 && win.JVE_APPLY.count === 0 && !win.JVE_APPLY.open['ev-open'],
      'announced=' + announced + ' count=' + win.JVE_APPLY.count);
    /* the county rows are static markup: the same read has to take the chip back off */
    check('a program that closes after load takes the county-page chip back off',
      !win.document.querySelector('.ar-open'), win.document.querySelector('.ar-t') && win.document.querySelector('.ar-t').textContent);
  }

  /* ---- no realtime socket at all: the minute check is the only thing keeping an open tab honest ----
     This is the local harness's own case (the public view is served on this origin, so live() opens no
     socket). It used to fail silently: a second watch() declaration shadowed the timer version, so the
     interval never existed, tabs stayed stale for hours, and nothing threw. These checks pin the path. */
  {
    const dom = new JSDOM(HTML, { runScripts: 'outside-only', url: 'https://jaxvendorevents.com/index.html', pretendToBeVisual: true });
    const win = dom.window, doc = win.document;
    let resp = OPEN, reads = 0;
    const intervals = [];
    win.JVE_AUTH = { sb: { from: () => ({ select: () => ({ eq: () => { reads++; return Promise.resolve(resp); } }) }) } };
    win.JVE_SB = { url: 'https://jaxvendorevents.com', key: 'anon' };   /* same origin -> no websocket */
    let vis = 'visible';
    Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => vis });
    /* the page's own clock, so the two-minute staleness rule can be reached without waiting two minutes */
    const realNow = win.Date.now;
    let clock = realNow();
    win.Date.now = () => clock;
    win.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
    win.eval(SRC);
    await new Promise(r => setTimeout(r, 200));
    const settle = () => new Promise(r => setTimeout(r, 200));
    const tick = async ms => { clock += ms; intervals.forEach(t => t.fn()); await settle(); };
    /* exactly one: a second watch() would register a second timer and double every poll */
    check('exactly one minute check is registered, even with no realtime socket',
      reads === 1 && intervals.length === 1, 'reads=' + reads + ' intervals=' + intervals.length);

    /* the organizer closes the program while the tab sits open on someone's desk */
    resp = { data: [{ event_id: 'ev-open', is_open: false, closes_on: day(9), fee_cents: 3500 }], error: null };
    await tick(60000);
    check('a tab that read under two minutes ago does not spend a request on the minute',
      reads === 1, 'reads=' + reads);
    await tick(61000);
    check('a tab left open past the minute re-reads and drops the closed market\'s chip',
      reads === 2 && !doc.querySelector('.ar-open') && win.JVE_APPLY.count === 0,
      'reads=' + reads + ' count=' + win.JVE_APPLY.count);

    vis = 'hidden';
    await tick(600000);
    check('a tab in the background stops spending requests', reads === 2, 'reads=' + reads);

    /* back to the tab: it re-reads at once rather than waiting out the minute */
    resp = OPEN;
    vis = 'visible';
    doc.dispatchEvent(new win.Event('visibilitychange'));
    await settle();
    check('coming back to the tab re-reads at once and the reopened market gets its chip back',
      reads === 3 && !!doc.querySelector('.ar-open') && win.JVE_APPLY.count === 2, 'reads=' + reads);

    /* the third trigger: a read that went stale while offline catches up when the network returns */
    clock += 61000;
    win.dispatchEvent(new win.Event('online'));
    await settle();
    check('a stale tab catches up when the network comes back', reads === 4, 'reads=' + reads);
    win.Date.now = realNow;
  }
  {
    /* realtime is optional: no channel support must not break the first read */
    const { win } = await mount(OPEN, { noClient: false });
    check('a client without realtime still reads and upgrades the buttons',
      win.JVE_APPLY.ready === true && win.JVE_APPLY.count === 2, 'ready=' + win.JVE_APPLY.ready + ' count=' + win.JVE_APPLY.count);
  }

  /* ---- the sheet following a new event with no program must go back to the organizer link ---- */
  {
    const { doc } = await mount(OPEN);
    const sheet = doc.getElementById('shApply');
    /* app.js rewrites href/label/marker on every open; the script must undo its own styling only */
    sheet.setAttribute('href', 'https://organizer.example/apply');
    sheet.setAttribute('data-apply-event', 'ev-closed');
    await new Promise(r => setTimeout(r, 140));
    check('the sheet button falls back to the organizer link for a closed program',
      sheet.getAttribute('href') === 'https://organizer.example/apply' &&
      sheet.querySelector('use').getAttribute('href') === '#i-ext' && !sheet.hasAttribute('data-ap-on'),
      sheet.getAttribute('href') + ' / ' + sheet.querySelector('use').getAttribute('href'));
    check('the fallback restores the new-tab target the upgrade removed',
      sheet.getAttribute('target') === '_blank' && sheet.getAttribute('rel') === 'noopener',
      sheet.getAttribute('target') + ' / ' + sheet.getAttribute('rel'));
  }

  /* ---- nothing to work with: leave the page exactly as it was ---- */
  {
    const { doc } = await mount({ data: null, error: { message: 'relation "market_programs_public" does not exist' } });
    check('a failed read announces nothing (no chip to draw)',
      (await mount({ data: null, error: { message: 'relation "market_programs_public" does not exist' } })).win.__announced === 0);
    check('a missing program table leaves every button untouched',
      doc.querySelector('[data-apply-event="ev-open"] a.xapply').getAttribute('href') === 'https://organizer.example/apply');
  }
  {
    const { doc, win } = await mount(OPEN, { noClient: true });
    check('no database client at all: no crash, buttons untouched',
      doc.querySelector('[data-apply-event="ev-open"] a.xapply').getAttribute('href') === 'https://organizer.example/apply' &&
      win.JVE_APPLY && win.JVE_APPLY.ready === false);
  }

  console.log('\n' + (fail ? 'APPLY BUTTON TEST FAILED' : 'APPLY BUTTON TEST PASSED') + '  (' + pass + ' passed, ' + fail + ' failed)');
  process.exit(fail ? 1 : 0);
})();
