/* Local Stripe stand-in for qa/real_pg_check.sh (Nov 25 2026).
 *
 * This is not a fake module: scripts/stripe_reconcile.js loads its real stripeClient() and that client
 * builds real requests, pages them, parses the JSON and reports HTTP errors. Only the network boundary is
 * replaced — globalThis.fetch answers the two endpoints the CLI uses from a fixture file, and refuses any
 * other origin outright, so nothing here can reach Stripe.
 *
 *   STRIPE_STUB_FILE   the fixture {checkouts:[…], subscriptions:{cus_…:[…]}}
 *   STRIPE_STUB_CALLS  where to write the requests it served, so the harness can prove what was asked
 *
 * Load with: node --require qa/stripe_http_stub.cjs scripts/stripe_reconcile.js
 */
'use strict';
const fs = require('fs');

const fixture = JSON.parse(fs.readFileSync(process.env.STRIPE_STUB_FILE || '/tmp/stripe_fixture.json', 'utf8'));
const served = [];

const reply = (body, status = 200) => ({
  ok: status === 200,
  status,
  statusText: status === 200 ? 'OK' : 'Error',
  async json() { return body; }
});

globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  served.push({
    path: u.pathname,
    query: Object.fromEntries(u.searchParams),
    auth: (init && init.headers && init.headers.authorization) || ''
  });
  if (u.origin !== 'https://api.stripe.com') throw new Error('the local stub refuses to reach ' + u.href);

  if (u.pathname === '/v1/checkout/sessions') {
    const since = Number(u.searchParams.get('created[gte]') || 0);
    const data = (fixture.checkouts || []).filter(s => !since || Number(s.created) >= since);
    return reply({ object: 'list', data, has_more: false });
  }
  if (u.pathname === '/v1/subscriptions') {
    const customer = u.searchParams.get('customer') || '';
    return reply({ object: 'list', data: (fixture.subscriptions || {})[customer] || [], has_more: false });
  }
  return reply({ error: { message: 'the local stub has no fixture for ' + u.pathname } }, 404);
};

process.on('exit', () => {
  if (process.env.STRIPE_STUB_CALLS) {
    fs.writeFileSync(process.env.STRIPE_STUB_CALLS, JSON.stringify(served, null, 2));
  }
});
