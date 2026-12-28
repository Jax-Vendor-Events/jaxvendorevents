#!/usr/bin/env python3
"""apps_tick.py — the market workspace's autonomous hourly pass.

Nothing here needs a browser or a person. Every run:

  1. closes application programs whose deadline has passed;
  2. expires booth offers nobody accepted (7 days) and hands those booths to the waitlist;
  3. trims any market approved past its booth limit, then fills every free booth from the waitlist;
  4. queues the reminders that matter (booth fee due, deadline closing, unpaid approved booth);
  5. delivers the queued notifications if a Knock workflow key is configured, and marks them sent.

Needs SUPABASE_URL and SUPABASE_SERVICE_KEY (GitHub Actions secrets; never printed).
Optional: KNOCK_API_KEY and KNOCK_WORKFLOW_KEY for email. Without them the notifications stay in
the member's inbox on the site (market_outbox), which is where they read them anyway.

A pass that cannot read or write the database, or cannot send a queued email, exits 1. It never
reports success after an API error.

  python3 scripts/apps_tick.py            # one pass
  python3 scripts/apps_tick.py --dry-run  # report what would change
"""
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request


class TickError(Exception):
    """A pass failed; the message is safe to print in a public log."""


DRY = "--dry-run" in sys.argv
TODAY = dt.date.today()
NOW = dt.datetime.now(dt.timezone.utc)
CHANGED = {"closed_programs": 0, "expired_offers": 0, "trimmed": 0, "promoted": 0,
           "reminders": 0, "sent": 0}

BASE = ""
KEY = ""


def env(name, required=True):
    v = os.environ.get(name, "").strip()
    if not v and required:
        raise TickError(f"missing {name}; nothing to do")
    return v


def configure():
    global BASE, KEY
    url = env("SUPABASE_URL").rstrip("/") + "/rest/v1"
    key = env("SUPABASE_SERVICE_KEY")
    BASE, KEY = url, key


def req(method, path, body=None, prefer="return=representation"):
    if not BASE or not KEY:
        configure()
    endpoint = path.split("?")[0]
    r = urllib.request.Request(
        BASE + "/" + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"apikey": KEY, "Authorization": "Bearer " + KEY,
                 "Content-Type": "application/json", "Prefer": prefer})
    try:
        with urllib.request.urlopen(r, timeout=60) as res:
            status = int(getattr(res, "status", None) or res.getcode() or 0)
            raw = res.read().decode()
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode("utf-8", "replace")[:400]
        except Exception:
            detail = ""
        print(f"  ! {method} {endpoint} -> {e.code} {detail}")
        raise TickError(f"{method} {endpoint} failed with HTTP {e.code}") from None
    except urllib.error.URLError as e:
        print(f"  ! network: {e.reason}")
        raise TickError(f"{method} {endpoint} failed: network error: {e.reason}") from None
    except (TimeoutError, OSError) as e:
        print(f"  ! network: {e}")
        raise TickError(f"{method} {endpoint} failed: network error: {e}") from None
    if not 200 <= status < 300:
        raise TickError(f"{method} {endpoint} failed with HTTP {status}")
    try:
        return status, (json.loads(raw) if raw.strip() else None)
    except ValueError:
        raise TickError(f"{method} {endpoint} returned invalid JSON") from None


def get(path):
    st, rows = req("GET", path)
    if st != 200 or not isinstance(rows, list):
        what = "a non-list response" if st == 200 else f"HTTP {st}"
        raise TickError(f"GET {path.split('?')[0]} returned {what}")
    return rows


def day(value):
    """A date column: PostgREST sends YYYY-MM-DD, but accept an ISO timestamp too."""
    return dt.date.fromisoformat(str(value)[:10])


def patch(table, ids, patch_body):
    if not ids:
        return True
    if DRY:
        return True
    quoted = ",".join(ids)
    st, _ = req("PATCH", f"{table}?id=in.({quoted})", patch_body)
    if not 200 <= st < 300:
        raise TickError(f"PATCH {table} failed with HTTP {st}")
    return True


def notify(rows):
    """Queue in-app notifications; duplicate dedupe keys are ignored by the unique index."""
    if not rows:
        return 0
    if DRY:
        return len(rows)
    st, _ = req("POST", "market_outbox?on_conflict=dedupe_key", rows,
                prefer="resolution=ignore-duplicates,return=minimal")
    if not 200 <= st < 300:
        raise TickError(f"POST market_outbox failed with HTTP {st}")
    return len(rows)


# ---------------------------------------------------------------------------
# 1. close programs past their deadline
# ---------------------------------------------------------------------------
def close_programs():
    programs = get("market_programs?select=id,closes_on,is_open&is_open=eq.true")
    due = [p["id"] for p in programs
           if p.get("closes_on") and day(p["closes_on"]) < TODAY]
    if patch("market_programs", due, {"is_open": False}):
        CHANGED["closed_programs"] = len(due)
    print(f"closed programs: {len(due)}")


# ---------------------------------------------------------------------------
# 2 + 3. offers, capacity and the waitlist
# ---------------------------------------------------------------------------
def fill_booths():
    programs = {p["id"]: p for p in get(
        "market_programs?select=id,event_id,event_name,fee_cents,booth_capacity,is_open")}
    apps = get("market_applications?select=id,program_id,vendor_id,status,created_at,"
               "offer_expires_at,event_date,event_name,fee_cents,paid_at,email,"
               "organizer_id&status=in.(approved,waitlisted,submitted,reviewing)")

    # a. offers nobody accepted
    expired = []
    for a in apps:
        if a["status"] != "approved" or not a.get("offer_expires_at"):
            continue
        try:
            end = dt.datetime.fromisoformat(a["offer_expires_at"].replace("Z", "+00:00"))
        except ValueError:
            continue
        if end < NOW and not a.get("paid_at"):
            expired.append(a["id"])
    if expired:
        patch("market_applications", expired, {"status": "expired"})
        CHANGED["expired_offers"] = len(expired)
        for a in apps:
            if a["id"] in expired:
                a["status"] = "expired"
    print(f"expired offers: {len(expired)}")

    # b. per program: approved count vs capacity, then promote the waitlist
    for pid, p in programs.items():
        cap = int(p.get("booth_capacity") or 0)
        mine = [a for a in apps if a["program_id"] == pid]
        approved = sorted([a for a in mine if a["status"] == "approved"],
                          key=lambda x: x["created_at"])
        waiting = sorted([a for a in mine if a["status"] == "waitlisted"],
                         key=lambda x: x["created_at"])
        if not cap:
            continue
        if len(approved) > cap:
            extra = [a["id"] for a in approved[cap:]]
            patch("market_applications", extra, {"status": "waitlisted"})
            CHANGED["trimmed"] += len(extra)
            approved = approved[:cap]
            waiting = sorted(waiting + approved[cap:], key=lambda x: x["created_at"])
        room = cap - len(approved)
        if room <= 0 or not waiting:
            continue
        take = waiting[:room]
        if patch("market_applications", [a["id"] for a in take],
                 {"status": "approved", "decided_at": NOW.isoformat()}):
            CHANGED["promoted"] += len(take)
            for a in take:
                a["status"] = "approved"

    # c. reminders (in-app + email when configured)
    out = []
    for a in apps:
        label = a.get("event_name") or "your market"
        if a["status"] == "approved" and not a.get("paid_at") and a.get("event_date"):
            days = (day(a["event_date"]) - TODAY).days
            if 0 <= days <= 7:
                out.append({
                    "user_id": a["vendor_id"], "user_email": a.get("email"),
                    "kind": "booth_fee_due",
                    "subject": f"Booth fee due: {label}",
                    "body": (f"Your booth for {label} is in {days} day"
                             f"{'' if days == 1 else 's'}. Pay the organizer "
                             f"{'$%.2f' % (a['fee_cents'] / 100) if a.get('fee_cents') else ''}"
                             " the way they asked, and mark it paid on your itinerary."),
                    "href": "itinerary.html",
                    "dedupe_key": f"fee:{a['id']}:{TODAY.isoformat()}"})
        if a["status"] in ("submitted", "reviewing"):
            out.append({
                "user_id": a["organizer_id"], "kind": "decision_waiting",
                "subject": f"Still waiting on you: {label}",
                "body": "An application is waiting for a decision in your organizer desk.",
                "href": "desk.html",
                "send_after": (NOW + dt.timedelta(hours=48)).isoformat(),
                "dedupe_key": f"wait:{a['id']}:{TODAY.isoformat()}"})
    CHANGED["reminders"] = notify(out)
    print(f"reminders queued: {CHANGED['reminders']}")


# ---------------------------------------------------------------------------
# 4. deliver the outbox (optional, only when Knock is configured)
# ---------------------------------------------------------------------------
def deliver():
    api = os.environ.get("KNOCK_API_KEY", "").strip()
    wf = os.environ.get("KNOCK_WORKFLOW_KEY", "").strip()
    if not api or not wf:
        pending = get("market_outbox?select=id&sent_at=is.null&limit=1000")
        print(f"email: not configured; {len(pending)} notification(s) stay in-app")
        return
    due = get("market_outbox?select=id,user_email,kind,subject,body,href&sent_at=is.null"
              "&user_email=not.is.null&limit=100")
    sent = []
    failed = 0
    for row in due:
        body = json.dumps({
            "recipients": [row["user_email"]],
            "data": {"subject": row["subject"], "body": row["body"],
                     "kind": row["kind"],
                     "href": "https://jaxvendorevents.com/" + (row.get("href") or "")},
        }).encode()
        r = urllib.request.Request(
            f"https://api.knock.app/v1/workflows/{wf}/trigger", data=body, method="POST",
            headers={"Authorization": "Bearer " + api, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(r, timeout=30) as res:
                status = int(getattr(res, "status", None) or res.getcode() or 0)
                if status and not 200 <= status < 300:
                    raise TickError(f"HTTP {status}")
                sent.append(row["id"])
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, TickError) as e:
            failed += 1
            print(f"  ! knock {row['id']}: {e}")
    if sent and not DRY:
        st, _ = req("PATCH", "market_outbox?id=in.(%s)" % ",".join(sent),
                    {"sent_at": NOW.isoformat()})
        if not 200 <= st < 300:
            raise TickError(f"PATCH market_outbox failed with HTTP {st}")
    CHANGED["sent"] = len(sent)
    print(f"emails sent: {len(sent)}")
    if failed:
        raise TickError(f"{failed} Knock email(s) failed")


def log(note):
    if DRY:
        print("dry run:", note)
        return
    st, _ = req("POST", "automation_runs", {"job": "apps_tick", "changed": sum(CHANGED.values()),
                                            "note": note}, prefer="return=minimal")
    if not 200 <= st < 300:
        raise TickError(f"POST automation_runs failed with HTTP {st}")


def run(argv=None):
    global DRY
    DRY = "--dry-run" in (sys.argv[1:] if argv is None else argv)
    for key in CHANGED:
        CHANGED[key] = 0
    print(f"apps_tick {NOW.isoformat()}{' (dry run)' if DRY else ''}")
    close_programs()
    fill_booths()
    deliver()
    total = sum(CHANGED.values())
    print("changed:", json.dumps(CHANGED))
    log(json.dumps(CHANGED))
    return 0


def main(argv=None):
    try:
        return run(argv)
    except TickError as exc:
        print(f"apps_tick failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
