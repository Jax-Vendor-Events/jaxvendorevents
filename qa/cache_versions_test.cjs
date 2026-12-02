/* Cache versions (Dec 2 2026). A service worker caches by full URL, query string included, so a page
   that asks for apply.js?v=ws4 while the shell precached apply.js?v=ws2 gets nothing offline — the
   mismatch is silent and only shows up as an unstyled or dead page with no network. That happened once
   (ws2 vs ws4); this check keeps every precached version equal to the version the pages request, in
   both directions:
     - a versioned entry in SHELL must be the version some precached page actually loads (no stale
       entries left behind after a bump), and
     - a versioned asset a precached page loads must be in SHELL at that exact version (no page left
       behind after a bump).
   Pages that are not precached (fl/ county pages, admin.html) are deliberately out of scope: they are
   not meant to work offline. Run: cd qa && node cache_versions_test.cjs                        */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  -> ' + String(detail).slice(0, 900) : ''}`); }
}

/* ---- the shell, exactly as sw.js declares it ---- */
const shellBlock = /var\s+SHELL\s*=\s*\[([\s\S]*?)\]\s*;/.exec(sw);
const SHELL = shellBlock ? [...shellBlock[1].matchAll(/'([^']*)'/g)].map(m => m[1]) : [];
const shellSet = new Set(SHELL);
const CACHE = (/var\s+CACHE\s*=\s*'([^']*)'/.exec(sw) || [])[1] || '';

const isVersioned = u => /\?v=[A-Za-z0-9._-]+/.test(u);
const assetOf = u => u.split('?')[0];
const norm = u => u.replace(/^\.\//, '').replace(/^\//, '');

const pages = SHELL.filter(u => /\.html$/.test(u) && !u.includes('?')).map(norm);

check('sw.js declares a precache list', SHELL.length > 0, 'SHELL not found');
check('sw.js cache name is versioned, so an asset change can be evicted', /^jve-[a-z0-9]+$/.test(CACHE), CACHE);
check('the shell precaches pages', pages.length > 0, pages.join(' '));

/* ---- what each precached page asks for (src/href, query string included) ---- */
const loadedBy = new Map();       /* versioned URL -> [pages] */
const pageNeeds = [];             /* { page, url } for versioned local refs */
for (const page of pages) {
  const file = path.join(ROOT, page);
  const html = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  for (const m of html.matchAll(/(?:src|href)="([^"]*)"/g)) {
    const raw = m[1];
    if (!raw || /^(?:[a-z]+:|\/\/|#)/i.test(raw)) continue;   /* absolute, mailto:, fragment */
    const url = norm(raw.split('#')[0]);
    if (!isVersioned(url)) continue;
    if (!loadedBy.has(url)) loadedBy.set(url, []);
    loadedBy.get(url).push(page);
    pageNeeds.push({ page, url });
  }
}

/* ---- every precached entry points at a real file ---- */
const missingFiles = SHELL
  .filter(u => !/^\.?\/?$/.test(u))
  .filter(u => !fs.existsSync(path.join(ROOT, norm(assetOf(u)))))
  .map(u => norm(assetOf(u)));
check('every precached entry exists on disk', missingFiles.length === 0, missingFiles.join(', '));
check('every precached page exists on disk',
  pages.filter(p => !fs.existsSync(path.join(ROOT, p))).length === 0,
  pages.filter(p => !fs.existsSync(path.join(ROOT, p))).join(', '));

/* ---- direction 1: no stale version left in the shell ---- */
const staleShell = SHELL.filter(isVersioned).filter(u => !loadedBy.has(norm(u)));
check('every versioned entry in SHELL is the version a precached page loads',
  staleShell.length === 0, staleShell.join(', '));

/* ---- direction 2: no page asks for a version the shell did not cache ---- */
const uncached = pageNeeds.filter(({ url }) => !shellSet.has(url));
const uncachedList = [...new Set(uncached.map(x => `${x.page} wants ${x.url}`))];
check('every versioned asset a precached page loads is in SHELL at that version',
  uncachedList.length === 0, uncachedList.slice(0, 25).join(' | '));

/* ---- one version per asset, so "matches" has a single answer ---- */
const byAsset = new Map();
for (const { page, url } of pageNeeds) {
  const a = assetOf(url);
  if (!byAsset.has(a)) byAsset.set(a, new Map());
  byAsset.get(a).set(url, (byAsset.get(a).get(url) || []).concat(page));
}
const split = [...byAsset].filter(([, versions]) => versions.size > 1)
  .map(([a, versions]) => a + ': ' + [...versions.keys()].join(' / '));
check('no asset is loaded at two different versions by precached pages', split.length === 0, split.join(' | '));

/* ---- the regression this check was written for ---- */
const applyShell = SHELL.map(norm).find(u => /^apply\.js\?v=/.test(u));
const applyPage = pageNeeds.filter(x => x.page === 'apply.html' && /^apply\.js\?v=/.test(x.url)).map(x => x.url);
check('apply.html and the shell ask for the same apply.js build',
  !!applyShell && applyPage.length === 1 && applyPage[0] === applyShell,
  `shell ${applyShell} vs page ${applyPage.join('|')}`);

/* ---- the workspace pages are in the shell at all (they shipped without it once) ---- */
const workspacePages = ['apply.html', 'desk.html', 'itinerary.html', 'plans.html'];
const absent = workspacePages.filter(p => !shellSet.has(p));
check('the market workspace pages are precached', absent.length === 0, absent.join(', '));

console.log(`\n${fail === 0 ? 'CACHE VERSION TEST PASSED' : fail + ' CACHE VERSION CHECK(S) FAILED'}  (${pass} passed, ${fail} failed)`);
process.exitCode = fail === 0 ? 0 : 1;
