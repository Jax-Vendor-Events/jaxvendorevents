#!/usr/bin/env node
'use strict';
/*
 * Jax Vendor Events · shared header/footer layout test (headless Chromium).
 *
 * Every page is served from this repo over a local HTTP server (the pages use root-absolute
 * URLs such as /jve.css, so file:// is not representative) and measured at 1280x900 and
 * 375x812, once with JavaScript disabled and once with it enabled.
 *
 * What must hold, measured from computed styles and element boxes:
 *   JS off  one site header (header.top) on pages that carry one; the menu links are laid out
 *           inside the header and the viewport at both widths, wrapping into place at phone
 *           width instead of being clipped or hidden; the hamburger is hidden, since only the
 *           script can open it; one footer with a visible "Apply to a market" link; no
 *           horizontal overflow; the site font (Inter) loaded, so text is not falling back to
 *           whatever the machine has.
 *   JS on   exactly one *visible* site header (the fb shell bar, or header.top where fb.js is
 *           not loaded), no leftover #wsTop placeholder, no second visible bar, same footer
 *           rules. The four workspace pages must have exactly one header element in total.
 *   Also    404.html: footer spans the viewport at the bottom of the document and the content
 *           stays centred; workspace pages: header gutter preserved, burger hidden or clear of
 *           the menu.
 *
 * One page state is expected behaviour rather than a failure, and every run prints which pages
 * are in it so it cannot pass unobserved:
 *   gated   pages whose <html> carries class="authwait" and require a login (account, admin, join,
 *           list). auth.css hides every child of <body> except the session-check card until
 *           auth.js clears the class, and auth.js needs JavaScript, so with JS off these pages
 *           show only that card. The test asserts the card is visible and readable and leaves the
 *           covered header/footer alone. Public pages must never carry the class: they have to
 *           render without a session check, with or without scripting.
 *   Every page carries a <noscript> rule that hides the hamburger and wraps header.top's menu
 *   into the header below 880px, so with scripting off the links stay reachable instead of
 *   being hidden behind a button that cannot open. A page whose menu disappears at phone width,
 *   or shows a hamburger that cannot work, fails.
 *
 * map.html is a zero-second redirect stub, so it is checked as source (meta refresh, no footer)
 * instead of being rendered.
 *
 * Usage:
 *   cd qa
 *   npm ci
 *   npx playwright install chromium
 *   node shell_layout_test.cjs                    # every page
 *   node shell_layout_test.cjs apply.html 404.html
 *   PAGE_FILTER=fl/ node shell_layout_test.cjs    # substring filter over page paths
 *
 * Exit status: 0 all checks pass, 1 at least one failed, 2 Playwright/Chromium unavailable.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const WIDTHS = [1280, 375];
const HEIGHTS = { 1280: 900, 375: 812 };

const WORKSPACE = new Set(['apply.html', 'desk.html', 'itinerary.html', 'plans.html']);
const NO_HEADER = new Set(['404.html', 'kit.html']); // deliberately headerless pages
const REDIRECT = 'map.html';                          // redirect stub, checked as source

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.webmanifest': 'application/manifest+json',
};

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (e) {
  console.error('playwright is not installed.\n  cd qa && npm ci && npx playwright install chromium');
  process.exit(2);
}

// Chromium aborts at startup (SIGTRAP in SkFontMgr) on a machine with no fontconfig at all,
// which is how bare containers look. Fail with something readable instead of a browser crash.
if (!process.env.FONTCONFIG_FILE && !fs.existsSync('/etc/fonts/fonts.conf')) {
  console.error('Chromium needs a fontconfig configuration.\n'
    + '  install one (e.g. apt-get install fontconfig fonts-liberation), or point FONTCONFIG_FILE at a fonts.conf');
  process.exit(2);
}

/* ------------------------------------------------------------------ pages */

function discover() {
  const pages = fs.readdirSync(ROOT)
    .filter(f => f.endsWith('.html'))
    .sort()
    .concat(fs.readdirSync(path.join(ROOT, 'fl'))
      .filter(f => f.endsWith('.html'))
      .sort()
      .map(f => 'fl/' + f));
  const only = process.argv.slice(2).filter(a => !a.startsWith('-'));
  const filter = process.env.PAGE_FILTER;
  return pages.filter(p => {
    if (only.length) return only.includes(p) || only.includes(p.replace(/^fl\//, ''));
    if (filter) return p.includes(filter);
    return true;
  });
}

function checkRedirectStub() {
  const html = fs.readFileSync(path.join(ROOT, REDIRECT), 'utf8');
  const errs = [];
  if (!/http-equiv="refresh"[^>]*content="0;url=index\.html#map"/.test(html)) errs.push('map.html lost its zero-second meta refresh');
  if (/<footer\b/.test(html)) errs.push('map.html grew a footer (it is a redirect stub)');
  return errs;
}

/* ----------------------------------------------------------------- server */

function serve() {
  const server = http.createServer((req, res) => {
    let rel = decodeURIComponent(req.url.split('?')[0]);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/* -------------------------------------------------------------- measuring */

// Runs inside the page: returns geometry and computed styles only.
function probe() {
  const cs = el => getComputedStyle(el);
  const box = el => {
    const b = el.getBoundingClientRect();
    return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1),
      top: +b.top.toFixed(1), bottom: +b.bottom.toFixed(1), left: +b.left.toFixed(1), right: +b.right.toFixed(1) };
  };
  const shown = el => {
    if (!el) return false;
    const s = cs(el), b = el.getBoundingClientRect();
    return s.display !== 'none' && s.visibility !== 'hidden' && +s.opacity > 0 && b.width > 0 && b.height > 0;
  };
  const siteHeaders = [...document.querySelectorAll('header')]
    .filter(h => h.classList.contains('top') || h.classList.contains('fb-top'));
  const staticHeader = document.querySelector('header.top');
  const nav = staticHeader && staticHeader.querySelector('nav.nav');
  const links = nav ? [...nav.querySelectorAll('a')].map(a => ({
    text: a.textContent.trim(), r: box(a), display: cs(a).display, visibility: cs(a).visibility,
    offsetParent: !!a.offsetParent,
    textW: a.querySelector('span') ? +a.querySelector('span').getBoundingClientRect().width.toFixed(1) : 0,
  })) : [];
  const burger = staticHeader && staticHeader.querySelector('.jv-burger');
  const brand = staticHeader && staticHeader.querySelector('.brand');
  const gate = document.getElementById('authwait');
  const footer = document.querySelector('footer.jv-foot') || document.querySelector('footer');
  const apply = footer ? [...footer.querySelectorAll('a')].find(a => /^\/?apply\.html$/.test(a.getAttribute('href'))) : null;
  // A family name alone proves nothing: measure the same string with Inter and with a family
  // that cannot exist. Equal widths mean the page is falling back to a system sans.
  const measure = family => {
    const el = document.createElement('span');
    el.textContent = 'Apply to a market · 0123456789';
    el.style.cssText = 'position:absolute;left:-9999px;top:0;white-space:nowrap;font:400 100px ' + family;
    document.body.appendChild(el);
    const w = +el.getBoundingClientRect().width.toFixed(2);
    el.remove();
    return w;
  };
  const main = document.querySelector('main');
  const wrap = staticHeader && staticHeader.querySelector('.wrap');
  const footerWrap = footer && footer.querySelector('.wrap');
  return {
    path: location.pathname,
    authwait: document.documentElement.classList.contains('authwait'),
    gate: gate ? { visible: shown(gate), text: (gate.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80) } : null,
    vw: innerWidth, scrollW: document.documentElement.scrollWidth,
    docH: document.documentElement.scrollHeight, scrollY,
    siteHeaders: siteHeaders.length,
    visibleSiteHeaders: siteHeaders.filter(shown).length,
    headerClasses: siteHeaders.map(h => h.className + (shown(h) ? '' : ':hidden')),
    staticHeader: staticHeader ? { r: box(staticHeader), display: cs(staticHeader).display } : null,
    brand: brand ? { r: box(brand), text: (brand.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) } : null,
    wsTop: document.querySelectorAll('#wsTop').length,
    nav: nav ? { display: cs(nav).display, r: box(nav), scrollW: nav.scrollWidth } : null,
    links,
    burger: burger ? { display: cs(burger).display, r: box(burger) } : null,
    wrapPad: wrap ? { left: parseFloat(cs(wrap).paddingLeft), right: parseFloat(cs(wrap).paddingRight) } : null,
    footers: document.querySelectorAll('footer.jv-foot').length,
    allFooters: document.querySelectorAll('footer').length,
    footer: footer ? { r: box(footer), w: +footer.getBoundingClientRect().width.toFixed(1) } : null,
    footerWrap: footerWrap ? { left: parseFloat(cs(footerWrap).paddingLeft), x: +footerWrap.getBoundingClientRect().x.toFixed(1), w: +footerWrap.getBoundingClientRect().width.toFixed(1) } : null,
    apply: apply ? { r: box(apply) } : null,
    main: main ? { r: box(main), visible: shown(main), fs: cs(main).fontSize } : null,
    inter: document.fonts ? document.fonts.check('16px Inter') : false,
    interW: measure('Inter'),
    fallbackW: measure('"__NoSuchFace__"'),
  };
}

function verdict(page, m, { jsOn, width, auth }) {
  const errs = [];
  const L = `[${width}px]`;
  if (m.path.replace(/^\//, '') !== page) errs.push(`${L} navigated away to ${m.path}`);
  if (m.scrollW > m.vw + 1) errs.push(`${L} horizontal overflow: scrollWidth ${m.scrollW} > viewport ${m.vw}`);

  // The auth gate covers the whole document until auth.js clears it; with JS off only the
  // session-check card is meant to be on screen. Assert that it is there and readable.
  // auth.css hides every child of <body> except this card until auth.js clears the class.
  // That needs a reachable session check, so an offline run (or a browser with JS off) sees
  // the card; assert it is on screen and readable rather than measuring covered chrome.
  if (m.authwait) {
    if (auth === 'public') errs.push(`${L} public page is covered by html.authwait; it must render without a session check`);
    if (!m.gate || !m.gate.visible) errs.push(`${L} authwait card is not visible on a gated page`);
    else if (m.gate.text.length < 10) errs.push(`${L} authwait card has no readable text ("${m.gate.text}")`);
    return errs;
  }

  const wantsHeader = !NO_HEADER.has(page);
  if (jsOn) {
    if (m.wsTop !== 0) errs.push(`${L} leftover #wsTop after mount`);
    if (m.visibleSiteHeaders !== (wantsHeader ? 1 : 0)) {
      errs.push(`${L} visible site headers: ${m.visibleSiteHeaders} (want ${wantsHeader ? 1 : 0}) [${m.headerClasses}]`);
    }
    if (WORKSPACE.has(page) && m.siteHeaders !== 1) errs.push(`${L} ${m.siteHeaders} header elements on a workspace page, want 1 [${m.headerClasses}]`);
  } else {
    if (m.siteHeaders !== (wantsHeader ? 1 : 0)) {
      errs.push(`${L} site headers: ${m.siteHeaders} (want ${wantsHeader ? 1 : 0}) [${m.headerClasses}]`);
    }
    if (wantsHeader) {
      if (!m.staticHeader || m.staticHeader.display === 'none') errs.push(`${L} header.top is not rendered`);
      if (!m.brand || m.brand.r.w <= 0 || m.brand.r.h <= 0) errs.push(`${L} header brand missing or zero-size`);
      if (m.brand && m.brand.r.right > m.vw + 1) errs.push(`${L} header brand runs past the viewport`);
    }
    const navShown = m.nav && m.nav.display !== 'none';
    if (wantsHeader && m.links.length) {
      if (navShown) {
        const laid = m.links.filter(l => l.r.w > 0 && l.r.h > 0 && l.offsetParent && l.textW > 0);
        if (laid.length !== m.links.length) errs.push(`${L} menu links not laid out: ${laid.length}/${m.links.length} [${m.links.map(l => l.text + ':' + l.r.w + 'x' + l.r.h + ' text ' + l.textW).join(' | ')}]`);
        const outside = m.links.filter(l => l.r.left < -1 || l.r.right > m.vw + 1);
        if (outside.length) errs.push(`${L} menu links outside the viewport: ${outside.map(l => l.text + ' ' + l.r.left + '..' + l.r.right).join(', ')}`);
        if (m.staticHeader) {
          const clipped = m.links.filter(l => l.r.bottom > m.staticHeader.r.bottom + 1 || l.r.top < m.staticHeader.r.top - 1);
          if (clipped.length) errs.push(`${L} menu links clipped by the header box (header ${m.staticHeader.r.top}..${m.staticHeader.r.bottom}): ${clipped.map(l => l.text + ' ' + l.r.top + '..' + l.r.bottom).join(', ')}`);
        }
        if (m.wrapPad && (m.wrapPad.left < 18 || m.wrapPad.right < 18)) errs.push(`${L} header wrap lost its gutter: ${m.wrapPad.left}/${m.wrapPad.right}`);
        if (m.links.some(l => l.r.left < 18)) errs.push(`${L} menu link flush to the viewport edge: ${Math.min(...m.links.map(l => l.r.left))}`);
        const rows = new Set(m.links.map(l => Math.round(l.r.top))).size;
        if (width === 1280 && rows !== 1) errs.push(`${L} menu spread over ${rows} rows on desktop`);
        if (width === 375 && rows < 2) errs.push(`${L} menu did not wrap into place on a phone (${rows} row)`);
      } else {
        errs.push(`${L} menu hidden (display=${m.nav && m.nav.display}); with no scripting it must wrap into the header`);
      }
      if (m.links.length !== 4) errs.push(`${L} menu has ${m.links.length} links, want 4`);
      if (navShown && m.burger && m.burger.display !== 'none') errs.push(`${L} hamburger is visible with scripting off, but only the script can open it`);
    }
    if (m.burger && m.burger.display !== 'none' && m.links.length && navShown) {
      const b = m.burger.r;
      const overlap = m.links.some(l => !(l.r.right <= b.left || l.r.left >= b.right || l.r.bottom <= b.top || l.r.top >= b.bottom));
      if (overlap) errs.push(`${L} hamburger overlaps the menu`);
    }
  }

  if (page !== REDIRECT) {
    if (m.footers !== 1) errs.push(`${L} ${m.footers} footers, want 1`);
    if (!m.apply || m.apply.r.w <= 0 || m.apply.r.h <= 0) errs.push(`${L} footer "Apply to a market" link missing or invisible`);
    if (m.footerWrap && m.footerWrap.left < 18) errs.push(`${L} footer wrap lost its gutter: ${m.footerWrap.left}`);
    if (!m.inter || Math.abs(m.interW - m.fallbackW) < 0.5) {
      errs.push(`${L} Inter did not load (text would fall back to a system font): Inter ${m.interW}px vs fallback ${m.fallbackW}px, check=${m.inter}`);
    }
  }

  if (page === '404.html') {
    const f = m.footer && m.footer.r;
    if (!f) errs.push(`${L} 404 has no footer`);
    else {
      if (f.w < m.vw - 2) errs.push(`${L} 404 footer is ${f.w} wide, viewport ${m.vw}`);
      if (Math.abs((f.bottom + m.scrollY) - m.docH) > 2) errs.push(`${L} 404 footer bottom ${(f.bottom + m.scrollY).toFixed(1)} != document height ${m.docH}`);
    }
    if (!m.main || !m.main.visible) errs.push(`${L} 404 content not rendered`);
    else {
      const centre = m.main.r.x + m.main.r.w / 2;
      if (Math.abs(centre - m.vw / 2) > 2) errs.push(`${L} 404 content not centred: ${centre.toFixed(1)} vs ${m.vw / 2}`);
      if (f && m.main.r.bottom > f.top + 1) errs.push(`${L} 404 content overlaps its footer`);
    }
  }
  return errs;
}

/* ------------------------------------------------------------------- main */

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

(async () => {
  const pages = discover();
  if (!pages.length) { console.error('no pages matched'); process.exit(2); }
  // map.html redirects itself to index.html on load, so it is checked as source only
  const rendered = pages.filter(p => p !== REDIRECT);

  // Pages that require a login redirect an anonymous visitor to login.html once auth.js runs.
  const AUTH = new Map(pages.map(p => {
    const head = fs.readFileSync(path.join(ROOT, p), 'utf8').slice(0, 4000);
    const m = /data-auth="([a-z]+)"/.exec(head);
    return [p, m ? m[1] : null];
  }));

  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;

  const browser = await chromium.launch();
  const failures = [];
  const rows = [];
  let checks = 2;

  for (const e of checkRedirectStub()) failures.push({ page: REDIRECT, mode: 'source', width: '-', err: e });

  for (const jsOn of [false, true]) {
    const mode = jsOn ? 'js-on' : 'js-off';
    for (const width of WIDTHS) {
      const ctx = await browser.newContext({ javaScriptEnabled: jsOn, viewport: { width, height: HEIGHTS[width] } });
      await pool(rendered, 4, async page => {
        const p = await ctx.newPage();
        const errs = [];
        try {
          await p.goto(`${base}/${page}`, { waitUntil: 'load', timeout: 20000 });
          await p.evaluate(() => document.fonts.ready).catch(() => {});
          if (jsOn) await p.waitForTimeout(650);
          const m = await p.evaluate(probe);
          const auth = AUTH.get(page);
          const login = jsOn && (auth === 'member' || auth === 'admin') && m.path.replace(/^\//, '') === 'login.html';
          if (!login) errs.push(...verdict(page, m, { jsOn, width, auth }));
          checks += 1;
          const gate = m.authwait;
          rows.push({
            page, mode, width, gate, login,
            headers: m.siteHeaders, visible: m.visibleSiteHeaders, links: m.links.length,
            rows: new Set(m.links.map(l => Math.round(l.r.top))).size,
            nav: m.nav ? m.nav.display : '-',
            footerW: m.footer ? m.footer.w : 0,
            apply: m.apply ? `${m.apply.r.w}x${m.apply.r.h}` : '-',
            scrollW: m.scrollW, inter: m.inter ? 'yes' : 'no',
          });
        } catch (e) {
          errs.push(`page failed: ${String(e.message).split('\n')[0]}`);
        }
        for (const err of errs) failures.push({ page, mode, width, err });
        await p.close();
      });
      await ctx.close();
    }
  }

  await browser.close();
  server.close();

  const gated = rows.filter(r => r.gate);
  for (const r of rows) {
    const state = r.login ? 'login-redirect' : r.gate ? 'gated' : '';
    console.log(`${r.mode.padEnd(6)} ${String(r.width).padEnd(4)} ${r.page.padEnd(28)} headers=${r.headers}(${r.visible} visible) links=${r.links}${r.links ? ' rows=' + r.rows : ''} nav=${r.nav} footerW=${r.footerW} apply=${r.apply} scrollW=${r.scrollW} inter=${r.inter} ${state}`);
  }
  if (failures.length) {
    console.log('\nFAILURES');
    for (const f of failures) console.log(`  ${f.page} ${f.mode} ${f.width}: ${f.err}`);
  }
  if (gated.length) {
    const names = [...new Set(gated.map(r => r.page))];
    console.log(`\nnote: ${names.length} page(s) stayed behind the html.authwait gate during this run (session-check card only): ${names.join(' ')}`);
    console.log('      auth.js clears the gate only after a reachable Supabase session check; with scripting off or no network it cannot.');
  }
  const logins = rows.filter(r => r.login).map(r => r.page);
  if (logins.length) console.log(`\nnote: member/admin pages redirected an anonymous visitor to login.html: ${[...new Set(logins)].join(' ')}`);
  console.log(`\n${failures.length ? 'SHELL LAYOUT TEST FAILED' : 'SHELL LAYOUT TEST PASSED'}  pages=${pages.length} views=${rows.length} checked=${checks} failed=${failures.length}`);
  process.exit(failures.length ? 1 : 0);
})();
