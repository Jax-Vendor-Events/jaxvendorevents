# Jax Vendor Events (private draft)

> **Since Nov 2, 2026: accounts + member database.** Listings, vendor profiles, paid placements and the finder's memory
> live in the member database (Supabase, Row Level Security on every table), not in this repo. Pages get them through
> `auth.js` (login, tiers, paywall); free and logged-out visitors only receive teasers. GitHub Actions use
> `scripts/db_sync.py` (pull → run → push, with a version lock) and the `SUPABASE_URL` / `SUPABASE_SERVICE_KEY` secrets.
> Tools that edit `data/*.json` (e.g. `tools/add_profile.py`) run on a pulled copy: `db_sync.py pull profiles`, edit, `db_sync.py push profiles`.
> Only the public publishable key is in this repo (`auth-config.js`). Notes below about committing data files are historical.


Static directory of vendor markets across Florida (home base Jacksonville). Data in `data/events.json` (mirrored to `data/events.js` for the page). Draft only: noindex, robots Disallow, password gate. Not public yet.


Fonts: Fraunces and Inter (SIL Open Font License), self-hosted in fonts/.

## Vendor + organizer profiles (moderated)

- `join.html` is the "Create your profile" form (vendor or organizer). It posts a normal multipart form to FormSubmit, which emails it to `porchlight+jax@mail.tab.bot` with the subject **JVE profile: vendor** or **JVE profile: organizer**. The logo file arrives as an email attachment (FormSubmit only carries files on the normal POST, not its AJAX endpoint). Preferences are also saved on the visitor's device (`jve_prefs`) and drive **My matches** on the events page.
- Nothing is public until it is added to `data/profiles.json`. To approve a submission, copy the email's `profile_json` value into a file and run:

  ```
  python3 tools/add_profile.py --json-file submission.json --logo path/to/attached-logo.png
  # optional: --featured-until 2026-11-08   ($10/week featured vendor spotlight)
  # take one down: python3 tools/add_profile.py --remove <id>
  ```

  It validates the entry (links, no phone numbers or street addresses in public text, private email stays private unless they ticked "show"), copies the logo to `profiles/logos/`, rewrites `data/profiles.json` + `data/profiles.js`, and removes the two sample profiles the first time. Then commit those files and push.
- `profiles.html` is the directory (vendors / organizers, search, category, featured slot) and `profile.html?id=…` a single profile.

## Forms (FormSubmit, all to porchlight+jax@mail.tab.bot)

- `list.html` "List your event" → subject **New event listing: Jax Vendor Events** (AJAX via `forms.js`).
- `pricing.html#get-featured` "Get featured" → subject **Get featured request: Jax Vendor Events**.
- Newsletter signup (newsletter page + every footer) → **New signup: Jax Vendor Events weekly email** (`signup.js`). At launch these move to the newsletter tool.
- Paid placements: buy buttons open the Stripe Payment Link in `data/checkout.json` when one is set, otherwise the "Book your spot" request form (see "Checkout and buy buttons").

## Pages added Nov 1, 2026

- `pricing.html` (advertise, draft prices), `sponsor.html` (media kit), `about.html`, `terms.html` (Terms + Privacy), `newsletter-2.html` (Issue #2 draft).
- Internal only (remove before launch): `plan.html` (business plan), `outreach.html` (outreach drafts), `newsletter-2.html` until it is sent.

## Checkout and buy buttons (added Nov 1, 2026)

- Every paid tier has one big button (`data-buy="<tier id>"`) on `pricing.html`, `sponsor.html`, `list.html` (upgrade card + after-submit upsell), the event sheet ("Run this market? Get it featured") and the vendor directory. `checkout.js` wires them all.
- **Prices/links live in `data/checkout.json`**, one line per tier:

  | tier id | what | price |
  |---|---|---|
  | `featured-event` | Featured event | $20/week |
  | `deadline-spotlight` | Deadline spotlight | $10 |
  | `organizer-plus` | Organizer Plus | $29/month |
  | `newsletter-sponsor` | Newsletter sponsor | $35/issue |
  | `directory-sponsor` | Directory sponsor | $75/month |
  | `featured-vendor` | Featured vendor | $10/week |
  | `vendor-pro` | Vendor Pro | $6/month |

- **To switch on card checkout for a tier:** paste its Stripe Payment Link (must start with `https://`) as the value, e.g. `"featured-event": "https://buy.stripe.com/..."`, and commit. Nothing else changes; the file is read fresh on every page load (the service worker never caches it). In Stripe, set each Payment Link's *After payment → Redirect* to `https://jaxvendorevents.com/thanks.html?tier=<tier id>` (the custom domain, live since Nov 1, 2026).
- **Live since Nov 1, 2026 (commit 874189b):** all 7 tiers carry real Stripe Payment Links. The launch offer (pricing) and founding-sponsor offer (media kit) always open the request form, because they need a reply before anyone pays; so does “Ask us” (tier `not-sure`).
- **Empty value = request form.** The button opens "Book your spot" on `pricing.html#get-featured` with that tier picked (hidden field `tier`, subject `Get featured request: Jax Vendor Events (<tier>)`, same auto-reply). So no button is ever dead, with or without Stripe.
- `thanks.html?tier=<id>` confirms payment, says what happens next for that tier (live within 24 h, we email when it is up) and has a short details form (subject `Paid placement details: Jax Vendor Events (<tier>)`, auto-reply on). Like every page it is behind the gate until launch, so a real customer can only reach it after go-public.
- `pricing.html` shows one audience at a time (Organizer / Business / Vendor switch; `#organizers`, `#businesses`, `#vendors` open each one; `?tier=<id>` opens the form).
- Service worker cache key `jve-rv2` (now `jve-pd1`, see Paid placements).

## Go-public checklist (only after Luis says so)

1. Point the domain at GitHub Pages (CNAME file + DNS), enforce HTTPS.
2. Delete `plan.html` and `outreach.html`; remove the gate script (`gate.js` + `class="locked"` on `<html>`) and every `<meta name="robots" content="noindex…">`.
3. Copy `robots-launch.txt` over `robots.txt`; replace the base URL in `sitemap.xml` with the real domain.
4. Wire the signup forms to the newsletter tool; bump the cache key in `sw.js`.

Note: the password gate is client-side and this repository is public, so page source (including `plan.html`) is readable on GitHub by anyone who looks for it. Make the repo private (needs a paid GitHub plan for Pages) or keep internal pages out of it if that matters.

## Hourly auto-refresh (added Nov 1, 2026)

- `.github/workflows/hourly-refresh.yml` runs `scripts/refresh.py` at 7 minutes past every hour (and on demand from the Actions tab → "Hourly refresh" → Run workflow). It costs nothing: public repos get free Actions minutes.
- The script (Python stdlib only, New York time) drops past dates, hides one-off listings whose last date has passed (`verify_status: "past"`, kept in the data), rolls weekly / "Nth weekday" markets forward ~10 weeks, dedupes by id, recomputes `stats`, stamps `checked_at` every run and `updated_at` when listings change, rewrites `data/events.json` + `data/events.js` and validates both. It commits only when the files changed; a push that races another commit is rebuilt on the latest copy.
- The home page badge reads "Updated X min ago" from `checked_at`.
- It does not discover new events or re-check organizer pages; that stays with the weekly data check.
- GitHub pauses scheduled workflows in a repo with no activity for 60 days; the hourly commits count as activity.

## Navigation redesign (Nov 1, 2026)

- Five destinations on every page: **Events · Deadlines · Saved · Newsletter · More** (bottom bar on phones, top bar on desktop). Events, Deadlines and Saved are views of `index.html` (`#deadlines`, `#saved`) that switch without a reload; the back button closes the event sheet and steps back through views (`#e=<id>` opens an event).
- Events home: sticky search + one row of chips (This weekend / Next weekend on Sundays, Next 2 weeks, Free, County, Category, Deadlines soon; "My matches" appears only when profile preferences exist) and a Sort menu (Soonest, Deadline, Free first, Near me by device location).
- No settings page: the old Settings sheet (5 color themes, dark-mode switch, home county) is gone. Appearance is the sun/moon button in the header (dark by default, remembered as `jve_look`). Everything for organizers/advertisers/about lives in the **More** sheet built by `theme.js`.
- Styles for this layer are in `ui.css` (loaded after `styles.css`; charcoal dark palette `#12141a` / cards `#1e222a`, teal accent).
- The newsletter "Send test to me" panel is internal: it only shows after opening any page once with `?admin=1`.
- Data files, `scripts/refresh.py`, `scripts/find_new.py` and the workflows are unchanged. Service worker cache key `jve-nx1`.

## Paid placements: automatic fulfillment (added Nov 1, 2026)

- **`data/paid.json`** (mirrored to `data/paid.js` as `window.JVE_PAID` for the pages) holds every active paid placement. Tab's fulfillment script writes it from Stripe payments (it lives on Tab's machine, not in this repo); you can also edit it by hand. Keys, all lists, dates `YYYY-MM-DD` inclusive:
  - `featured_events` `{event_id, from, until}` → gold **Featured** badge + pinned **Featured** group at the top of Events.
  - `deadline_spotlights` `{event_id, from, until}` → pinned **Spotlight** group at the top of Deadlines + badge.
  - `organizer_plus` `{name, event_ids[], profile_id, until}` → **Verified organizer** badge on those events (and their organizer profile) and a deadline spotlight on every one of them.
  - `directory_sponsor` `{name, line, url, logo, from, until}` → sponsor banner on the Events view, a sponsor card in the More sheet, and a “Supported by” line in every page footer. One at a time (the first live one shows).
  - `newsletter_sponsors` `{name, line, url, logo, issue_date}` → used by the weekly email (not shown on the site).
  - `featured_vendors` `{profile_id, from, until}` → Featured vendor at the top of the Vendors page (merged into `featured_until`).
  - `vendor_pro` `{profile_id, email_hash, until}` → gold **PRO** badge on that vendor profile. No emails are stored here.
- Anything outside its `from`–`until` window is hidden by the browser itself (`paid.js`), so an expired spot disappears at midnight even before the script prunes it. `logo` must be `sponsors/<file>` in this repo or an `https://` image URL.
- Changing paid.json needs **both** files updated (`paid.js` = `window.JVE_PAID=<same JSON>;`). An empty-but-valid file means no paid placements.
- `paid.js` (site logic) loads on every page right after `gate.js`. Service worker cache key `jve-pd1`.

## Market workspace: applications, itineraries and plans (added Nov 23, 2026)

The two-sided part of the product: a vendor applies to a market through the site, an organizer runs the
booth list, and both keep a schedule. Four pages, one migration, one hourly job.

- **`apply.html?e=<event id>`** (vendor): one form per market — booth type, fee, deadline and the
  organizer's own questions, prefilled from the vendor's apply kit. Shows the decision as a timeline,
  lets the vendor withdraw, and hands an approved booth to the itinerary in one tap. Without `?e` it
  lists every market taking applications. `apply.js`.
- **The listing's Apply button is automatic** (`apply-btn.js` on `index.html`): when a market has an
  open program, its Apply button — on the card and in the detail sheet — becomes the site's own one
  form (`apply.html?e=…`) instead of the organizer's off-site link, and says when applications close.
  Closed programs, markets without a program and Vendor Pro teaser cards keep their existing links.
  No listing is ever edited by hand: an organizer opening a program switches the button on. The same
  map draws the card's **Applications open** chip and the “Applications open” filter next to the
  county filter (counted by market, so two organizers on one event count once); both follow every
  re-read of the program list, and the filter is hidden when that list can't be loaded. The map
  (`map.js`) carries the same chip in its town panels and side list plus an “Applications open”
  toggle over the map, and the county/city pages (`fl/<county>-county.html`, generated by
  `scripts/build_area_pages.py`) chip the public teaser rows from the same read.
- **Batch apply** (`apply.html` with no `?e`, `apply.js`): the same page groups every open market by
  county and lets a vendor tick several and send one pass from the apply kit. Each market still goes
  through its own rules — fee, deadline, booth limit, auto-approve and its questions — because the
  rows go in through the same trigger as a single form. Booth type is chosen per market (defaulting to
  the kit's preference where that market offers it), and a required question any ticked market asks is
  asked once on the page — prefilled from the kit or the vendor's earlier answers — then stored only
  against the markets that require it. A market refuses only for something one pass cannot fix
  (closed, already applied, a booth that market doesn't sell) and says which, by name, while the rest
  still go. `apply_batch` lives in `supabase/migrations/20261125_batch_apply.sql`, capped at 25 a pass.
- **Live availability** (`apply-btn.js`): after the first read it subscribes to `market_programs`
  over Supabase Realtime and re-reads when an organizer opens, closes or prices a program, so an
  open tab (and every chip, filter and Apply button on it) follows a noon change without a reload.
  A visible tab also re-reads every couple of minutes and when the network comes back, so the page
  is right even if Realtime is off or blocked. The migration adds `market_programs` to the
  `supabase_realtime` publication when that publication exists.
- **Booth fee collection** (`booth_payments`, `booth_fee_claim` / `booth_fee_confirm`): once a booth
  is approved, `apply.html` shows the fee with the organizer's instructions and a short form where the
  vendor records how they paid (Square, PayPal, Venmo, Cash App, Zelle, card link, cash) and the
  reference. `desk.html` → Money lists every payment to confirm with the vendor, method and reference;
  confirming stamps `paid_at` and counts it as collected, “not received” clears it and puts the vendor
  back in the queue. Amount, market and organizer come from the application, and the table can only be
  written through those two functions. Money still goes straight to the organizer: the site never holds
  it and takes no cut.
- **`desk.html`** (organizer, Organizer Plus): programs (fee, deadline, booth types, questions,
  auto-approve, booth limit), the applicant pipeline (approve / waitlist / decline / mark paid, with
  the apply kit attached) and a booth-revenue report. `desk.js`.
- **`itinerary.html`** (vendor): the season day by day, built from approved applications or added by
  hand, with double-booking flags, fee totals, a status per stop, `.ics` export, a printable run sheet
  and `#s=<slug>` public share links. `itinerary.js`.
- **`plans.html`**: the software subscription plans — Starter (free), Vendor Pro $6/mo, Organizer Plus
  $29/mo — with the feature matrix. Buttons reuse the live Stripe Payment Links in `data/checkout.json`
  through `data-buy`, so there is no new payment plumbing. `plan-gate.js` holds the entitlement map the
  pages and the database agree on (`apply`, `itinerary.unlimited`, `itinerary.export`,
  `itinerary.share`, `desk`, `desk.automation`).
- Shared bits: `workspace.css`, `ws-shell.js` (header/footer for the workspace pages, before `theme.js`),
  `ws-inbox.js` (the member's notifications), menu entries in `theme.js`, service worker `jve-ws1`.

**To switch it on:** apply `supabase/migrations/*.sql` (`20261123_market_workspace.sql` and
`20261125_batch_apply.sql`). `.github/workflows/supabase-migrate.yml` does it for you on every change
to the folder: `scripts/supabase_migrate.py` runs the Management API's SQL endpoint with the
`SUPABASE_ACCESS_TOKEN` secret, applies only what is pending (tracked in `public.jve_migrations`) and
reports a file that changed after it ran. Without the secret, run the files by hand in the Supabase
SQL editor. They create `market_programs`, `market_applications`, `itineraries`,
`itinerary_stops`, `market_outbox`, `booth_payments`, `automation_runs`, the public views `market_programs_public` and
`itinerary_public`, and Row Level Security on all of it. Until it runs, the pages say the tables are
missing instead of failing silently.

**What runs by itself:** database triggers take the event, organizer and fee from the program (a browser
can't change them), refuse applications past the deadline, turn an approval past the booth limit into a
waitlist place, hold an approved booth for 7 days, and promote the next waitlisted vendor when a booth is
given up. `.github/workflows/apps-tick.yml` runs `scripts/apps_tick.py` hourly (`:23`) to close expired
programs, expire unclaimed offers, trim over-capacity approvals, fill free booths, and queue reminders
into `market_outbox` (shown in `ws-inbox.js`). The pass exits 1 when a Supabase or Knock API call fails,
so a failed run is never reported as a green one. Email is optional: set `KNOCK_API_KEY` and
`KNOCK_WORKFLOW_KEY` as Actions secrets and the same rows go out by email. `SUPABASE_URL` and
`SUPABASE_SERVICE_KEY` are the existing Actions secrets.

**Limits enforced in the database, not just the browser:** free plan = one itinerary with three stops
and no share link; Vendor Pro lifts those; Organizer Plus is required to create a program. Admins count
as every plan.

## Automatic revenue fulfillment: the Stripe webhook (added Nov 25, 2026)

Paying switches a plan on with nobody in the loop. `stripe-fulfill.js` is a small Node module (no
dependencies, never loaded by a page) that turns a signed Stripe event into exactly the rows the plan
gates already read; `qa/live_server.cjs` mounts it at **`POST /stripe/webhook`** on the same process and
port as the preview.

- **Signature first.** `Stripe-Signature` is checked as Stripe specifies it: `v1 = HMAC-SHA256(secret,
  "<t>.<raw body>")`, constant-time compare, five-minute timestamp tolerance. A missing, malformed,
  stale or wrong signature gets **400** and nothing is written. The signing secret comes from
  `STRIPE_WEBHOOK_SECRET` only — no key is in this repo and none is printed.
- **Exactly once — and safe to retry.** The event id is inserted into `stripe_events` before anything
  is applied. A delivery of an id that already reached `done` (or `stale`) answers
  `200 {duplicate:true}` and changes nothing. If applying an event throws, the row is kept as `failed`
  with `last_error`, the host answers 500, and Stripe's next delivery of that id is allowed to run
  again — the writes are all idempotent (a membership is activated in place, a placement is keyed by
  its Stripe checkout session, so one purchase never buys the window twice), so a crash after the work
  landed cannot double it. One member holds one live row per plan, enforced by a unique index rather
  than by reading first, so the checkout event and the subscription event of the same purchase landing
  together still leave one row. The `paid` document is written with its row version as the lock, so two
  checkouts landing at the same second both keep their window instead of one overwriting the other.
- **Failures that can never clear stop.** A thrown error is classified: a deterministic one (bad data, a
  constraint the row cannot satisfy, a payment for a member that does not exist) is recorded `dead`
  with `failure_kind = 'permanent'` and answered **200**, which is what ends Stripe's redelivery. A
  transient one (dropped connection, timeout, deadlock) stays `failed` and answers 500 so Stripe retries;
  after `MAX_ATTEMPTS` (5, `STRIPE_MAX_ATTEMPTS`) it is marked `dead` too. Either way exactly one
  attempt applies the work, and `/jve/state` shows `status`, `attempts`, `failure_kind` and `last_error`
  for every event.
- **Out of order.** `stripe_subjects` holds the newest `event.created` applied per subscription. An
  event that arrives late — a checkout delivered after the cancellation — is recorded `stale`, answers
  `200 {stale:true}`, and changes no rows, so it cannot revive a plan that was closed after it.
- **What it writes.** `checkout.session.completed` finds the member from `client_reference_id` (every
  buy button already sends it through `auth.js`), resolves the plan, and upserts an active row in
  `memberships` (the table `jve_has_tier()` / `my_plan()` read) and, for a one-off placement, an
  entry in the `paid` document in `site_data` (the document `paid.js` renders: featured events,
  spotlights, directory sponsor, vendor spotlight, newsletter sponsor). The plan is resolved from
  `metadata.tier`, else a `STRIPE_TIER_PRICES` price-id map, else the plan's monthly amount — so the
  two software plans work with a plain Payment Link and no Stripe configuration. A checkout whose
  `payment_status` is not `paid` (bank debit still clearing) is answered 200 and ignored; the plan
  opens when Stripe sends `checkout.session.async_payment_succeeded`.
- **A failed renewal keeps the plan for a week.** `invoice.payment_failed` and
  `customer.subscription.updated` with `past_due` do **not** close anything: they mark the rows of the
  subscription the event names with `past_due_since` (the first failure — a later retry cannot extend
  it) and move `until` to that date + 7 days while leaving the row `active`, so every gate the plan
  opens keeps working while Stripe retries the card. `jve_has_tier()` already reads status and
  `until`, so access stops by itself on the day after the window even if no scheduled pass runs. A
  recovered payment clears both at once: `invoice.payment_succeeded` (or `invoice.paid`) removes the
  marker and the grace deadline for the subscription it names, so a card that goes through never leaves
  the member looking past due until the next repair pass, and a later `active` / `trialing` subscription
  update does the same. Only a plan that carries a `stripe_subscription_id` can be put on a deadline or
  closed by a failed payment: a manual grant (a comp) has no charge to fail, so a failing invoice for
  something else leaves it alone. The account page
  says the same thing on the plan card — the plan stays listed as “payment retrying until <date>” with
  a note on what to do — instead of leaving a date to appear on a plan the member thought was paid.
- **What closes a plan at once — one subscription, never the whole account.**
  `customer.subscription.updated` with
  `unpaid` / `canceled` / `incomplete` / `incomplete_expired` / `paused`, and
  `customer.subscription.deleted` set **the rows of the subscription the event names** to `expired`
  with `until = today - 1` (so `jve_has_tier()` is false for that plan at once) and clear only the
  placements that plan owns. A member holding Vendor Pro and Organizer Plus keeps the other plan, its
  gated desk, and anything bought separately (a featured-event spot, a newsletter sponsorship) when one
  subscription ends. The subscription is read from the object (`subscription`, the subscription object's own
  id, invoice line/parent references), then the plan its price or amount names, then the member's one
  active plan; an event that names none while the member holds several changes nothing and is reported
  as ambiguous rather than guessing. Placement windows carry `stripe_subscription_id` so a cancellation
  clears its own purchases and nothing else.
- `supabase/migrations/20261126_stripe_billing.sql` adds the bookkeeping this needs: `stripe_events`
  (duplicate guard), `stripe_customers` (customer → member mapping) and `site_data` (the paid document;
  `if not exists` makes it a no-op where the table already exists), plus
  `memberships.stripe_subscription_id` (`add column if not exists`) — the column the webhook and the
  repair write and read, which nothing else in this repo creates — plus `memberships_live_uniq`, a
  partial unique index on `(user_id, tier)` for rows that are not `expired`, which is what makes
  "one live row per plan" true when two deliveries race (duplicates stacked before the index are
  closed out first, newest row kept). `20261127_stripe_retry_safe.sql`
  adds the retry columns (`status`, `attempts`, `last_error`, `processed_at`) and `stripe_subjects`;
  `20261128_stripe_failure_modes.sql` adds `failure_kind` and lets an event be recorded `dead`;
  `20261129_stripe_payment_grace.sql` adds `memberships.past_due_since`, the first-failure date the
  7-day grace window is counted from.
  RLS is on with no policies, so only the service role writes them.

**To go live:** apply the migrations, set `STRIPE_WEBHOOK_SECRET` on the host that runs
`stripe-fulfill.js`, and add that public URL (`https://<host>/stripe/webhook`) as a webhook endpoint in
the Stripe dashboard for `checkout.session.completed`, `customer.subscription.created|updated|deleted`
and `invoice.payment_failed|payment_succeeded` (`invoice.paid` is accepted too). The endpoint answers `GET /stripe/webhook` with `200 {configured:true}`
(or 503 when the secret is missing), so a host's health check can tell a misconfigured deploy from a
healthy one. It needs a runtime that executes Node and a Postgres connection to the project (the
harness supplies one through PGlite; a real host uses `SUPABASE_DB_URL`). `STRIPE_SECRET_KEY` is not needed by the webhook (the signature is the
authentication); the scheduled reconciliation below needs it to read subscriptions. **Left manual on
purpose:** the one-off placement tiers (`featured-event`, `deadline-spotlight`, `newsletter-sponsor`,
`featured-vendor`) should carry `metadata.tier` on their Payment Link so the window can be told apart
from a same-priced tier; the two subscription plans need nothing. GitHub Pages cannot receive a
webhook, so the endpoint has to run somewhere that executes Node (a small function or the harness).

**Scheduled reconciliation (added Nov 25, 2026).** `stripe-reconcile.js` is the safety net under the
webhook. `.github/workflows/stripe-reconcile.yml` runs `scripts/stripe_reconcile.js` hourly at `:37`,
which lists each known customer's subscriptions from Stripe (`status=all`) and compares them with the
memberships and plan placement windows those deliveries were supposed to write.

- **What it repairs.** A live subscription (`active` / `trialing`) with no active membership row gets
  one, tied to that subscription, with its plan resolved exactly the way the webhook resolves it
  (`metadata.tier`, then the price map, then the plan's monthly amount). When the plan also owns a
  placement window (Vendor Pro), a missing window is created and a lapsed one is extended; Organizer
  Plus is the membership, not a placement, so no window is invented for it. A membership row still
  active for a subscription Stripe reports `canceled`, `unpaid`, `paused` or `incomplete_expired` is
  demoted through the same scoped `demote()` the webhook uses, so only that plan and its own window
  close — a member holding two plans keeps the other one. A `past_due` plan inside its 7-day grace
  window is left alone; once the row's `until` has passed the pass records the lapse as a demotion,
  and a `past_due` row whose failure delivery never arrived has its window started and reported as
  `grace-started`.
- **Where it looks.** Three starting points. First, every paid checkout session Stripe returns for
  the last 30 days (`STRIPE_RECONCILE_DAYS`) that no `done` row in `stripe_events` accounts for is
  applied through the same `applyCheckout()` the webhook uses — this closes the *first*-purchase gap,
  where a missed delivery left no event row **and** no `stripe_customers` row to start from (Stripe
  keeps checkout sessions; its event feed only goes back 30 days). A repaired checkout is recorded as
  `reconcile:checkout:<session id>` (`done`), so the next pass skips it and it is applied exactly once.
  An async checkout that has not settled (`payment_status` not `paid`/`no_payment_required`) is left for
  its payment. Second, every customer in `stripe_customers` is compared as above. Third, any customer
  named by a `dead` or `failed` row in `stripe_events` is repaired too, including its missing mapping
  when the event names the member (`client_reference_id`, or the subscription's `metadata.user_id`).
- **What it will not guess.** A live subscription with no recognisable plan, a paid checkout that
  names no member or no plan, a customer with no member, and a membership whose subscription Stripe
  does not return for that customer are reported, not changed; a manual membership (no subscription id)
  is left alone and is not reported, because a comp is not drift. The script exits 1 when a customer or
  the checkout sweep could not be read, so the Actions run is red instead of quietly skipping them.
- **What it reports.** One `changed <action> {…}` line per repair — `recover-checkout`,
  `map-customer`, `activate-membership`, `placement-created` / `placement-extended`,
  `grace-started`, `demote-membership` — with the customer, member, plan, subscription and, for a
  demotion, why; then
  one JSON summary line (`customers`, `checkouts`, `subscriptions`, `changed`, `trimmed`, `skipped`,
  `failures`); the same summary goes into
  `automation_runs` as job `stripe_reconcile` with the number of changes and the `dead` / `failed`
  events the pass saw, so a delivery that could not be applied is still visible after the fact.
  `--dry-run` (or the workflow's dry-run input) reports the same without writing anything.
- **A delivery that gave up alerts once.** A `dead` row means Stripe stopped redelivering and the work
  may not have been applied, so the pass prints a red `::error` annotation with the event id, failure
  kind and last error, and — when `ALERT_WEBHOOK_URL` is set — POSTs `{text: "…"}` to it (a Slack
  incoming webhook works unchanged). The run exits 1, so the Actions run is red rather than a line in
  a log nobody reads. The previous pass's `automation_runs` note lists the ids it already reported, so
  one dead delivery alerts once instead of every hour for its 90-day life; a `failed` row is not
  alerted because Stripe is still retrying it.
- **The delivery log is trimmed.** `stripe_events` is a duplicate guard and a short audit trail, not an
  archive. Every pass first deletes the rows received more than 90 days ago; by then Stripe has long
  stopped redelivering (it gives up after about three days), the checkout sweep only looks back 30,
  and a dead event has been in every hourly report, so nothing reads a row that old. A dry run counts what it would trim and deletes nothing, and the summary line carries
  `trimmed`. If the trim itself fails it is reported like any other failure, so the run is red instead
  of the table growing unnoticed.
- **How it was proved.** `qa/real_pg_check.sh` creates a real Postgres database, applies
  `qa/pg_bootstrap.sql` (the Supabase platform objects and the member tables the site already had) and
  then every migration twice, seeds a paid checkout that has no delivery behind it, and runs the CLI
  twice with only `api.stripe.com` replaced by a fixture (`qa/stripe_http_stub.cjs`). It asserts the
  plan, window, mapping and `reconcile:checkout:<session id>` marker, that the second pass changes
  nothing, and that a comp is untouched while a paused plan is ended and an unpaid session is left
  alone. It also seeds a plan two days into a past-due grace window, proves the pass leaves it live
  and the plan gate open, then ages it past the deadline: the gate is closed before any pass runs and
  the next pass records the demotion. It also applies one purchase as two deliveries on two connections at the same moment and
  drives the interleaved inserts that used to stack two active rows: with the index the loser is
  refused (`23505`) and the member keeps one row; without it the same test leaves two, so the check
  fails when it should. It also ages two deliveries past the 90-day retention and one just inside it,
  then proves a pass removes exactly the old ones and keeps the boundary row and a fresh one.
- **To switch it on:** add `SUPABASE_DB_URL` (the Supabase **Session pooler** connection string,
  with the database password) and `STRIPE_SECRET_KEY` (a restricted key with read access to
  subscriptions is enough; its checkout-session list is read too) as Actions secrets;
  `STRIPE_TIER_PRICES` is reused if it is already set, and `ALERT_WEBHOOK_URL` (Slack-compatible) is
  optional for dead-delivery alerts. The workflow installs `pg` on the runner, so the repo still has
  no runtime dependencies. Run it by hand from the Actions tab → "Stripe
  reconciliation", or with `STRIPE_RECONCILE_DAYS=90 node scripts/stripe_reconcile.js` to sweep a
  wider window once.

## Read-only operations watchdog (added Dec 22, 2026)

`.github/workflows/ops-watch.yml` runs at 17 and 47 minutes past every hour and on manual dispatch.
It uses Python's standard library and HTTP GET only. It has no Supabase or Stripe secrets, writes
nothing to the database, and uses only read permissions (`actions: read` for run history;
`contents: read` for checkout).

- **Scheduled workflows:** for `find-new.yml`, `hourly-refresh.yml`, `apps-tick.yml` and
  `stripe-reconcile.yml`, it reads the latest scheduled run on `main` from the GitHub Actions API.
  "Latest" means the newest run by creation time. It fails when no scheduled run exists, when the
  latest scheduled run failed/cancelled/timed out, when a queued or in-progress run is older than
  the stale limit (measured from creation), or when the latest success finished more than the stale
  limit ago (150 minutes for hourly jobs, 240 minutes for find-new).
- **Public endpoints:** homepage, `api/events.json`, `feeds/events.ics` and `feeds/events.rss`. The
  check requires HTTPS (plain HTTP is allowed only for loopback tests), rejects credentials and
  fragments, allows at most two same-site safe redirects (same host and port; no HTTPS downgrade or
  cross-site redirect), enforces a 20-second timeout and a 5 MB response cap, checks status 200 and
  content type, and validates feed structure (JSON keys, count match, required event fields, event
  keys limited to the public schema allowlist in `api/events.schema.json`, dates and links; balanced
  ICS calendar/events with `SUMMARY` and `DTSTART` in each event; valid RSS XML with items and no
  DTD). The JSON feed is stale when its `as_of` date is more than one day before today in
  America/New_York time. Event dates in JSON and ICS, and dated RSS items, must not be in the past.
- **Stripe webhook (optional):** skipped unless `JVE_WEBHOOK_HEALTH_URL` is set. Do not guess the
  host: GitHub Pages is static and cannot receive webhooks. Set it as a repository Actions variable
  to the real health URL (for example `https://<host>/stripe/webhook`). The check requires HTTP 200,
  JSON content type, and `{"configured": true}`; a 503 or a static HTML page fails.
- **Run it locally:** `python3 scripts/ops_watch.py` (optional `JVE_BASE_URL`, `GITHUB_REPOSITORY`,
  `GITHUB_TOKEN`, `JVE_WEBHOOK_HEALTH_URL`). Unit tests: `python3 scripts/test_ops_watch.py` and
  `python3 scripts/test_scheduled_jobs.py`. `.github/workflows/watchdog-tests.yml` runs both on
  every pull request and push to `main`; its `watchdog` job is a required PR check. The bundled QA
  suites run with `npm test --prefix qa`.
- **Limits:** the watchdog runs inside GitHub Actions, so it cannot detect a full GitHub Actions
  outage or its own missed schedule. It does not send a separate alert webhook or deduplicate
  alerts. A failed check shows as a red Actions run with an `::error` annotation and a failed
  summary line. The owner must configure GitHub notifications, or an independent dead-man monitor,
  for real alerting.
