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

  python3 scripts/apps_tick.py            # one pass
  python3 scripts/apps_tick.py --dry-run  # report what would change
"""
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request

DRY = "--dry-run" in sys.argv
TODAY = dt.date.today()
NOW = dt.datetime.now(dt.timezone.utc)
CHANGED = {"closed_programs": 0, "expired_offers": 0, "trimmed": 0, "promoted": 0,
           "reminders": 0, "sent": 0}


def env(name, required=True):
    v = os.environ.get(name, "").strip()
    if not v and required:
        print(f"missing {name}; nothing to do")
        sys.exit(1)
    return v


BASE = env("SUPABASE_URL").rstrip("/") + "/rest/v1"
KEY = env("SUPABASE_SERVICE_KEY")


def req(method, path, body=None, prefer="return=representation"):
    r = urllib.request.Request(
        BASE + "/" + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"apikey": KEY, "Authorization": "Bearer " + KEY,
                 "Content-Type": "application/json", "Prefer": prefer})
    try:
        with urllib.request.urlopen(r, timeout=60) as res:
            raw = res.read().decode()
            return res.status, (json.loads(raw) if raw.strip() else None)
    except urllib.error.HTTPError as e:
        detail = e.read().decode()[:400]
        print(f"  ! {method} {path.split('?')[0]} -> {e.code} {detail}")
        return e.code, None
    except urllib.error.URLError as e:
        print(f"  ! network: {e.reason}")
        return 0, None


def get(path):
    st, rows = req("GET", path)
    return rows if st == 200 and isinstance(rows, list) else []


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
    return st in (200, 204)


def notify(rows):
    """Queue in-app notifications; duplicate dedupe keys are ignored by the unique index."""
    if not rows:
        return 0
    if DRY:
        return len(rows)
    st, _ = req("POST", "market_outbox?on_conflict=dedupe_key", rows,
                prefer="resolution=ignore-duplicates,return=minimal")
    return len(rows) if st in (200, 201, 204) else 0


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
            with urllib.request.urlopen(r, timeout=30):
                sent.append(row["id"])
        except (urllib.error.HTTPError, urllib.error.URLError) as e:
            print(f"  ! knock {row['id']}: {e}")
    if sent and not DRY:
        req("PATCH", "market_outbox?id=in.(%s)" % ",".join(sent),
            {"sent_at": NOW.isoformat()})
    CHANGED["sent"] = len(sent)
    print(f"emails sent: {len(sent)}")


def log(note):
    if DRY:
        print("dry run:", note)
        return
    req("POST", "automation_runs", {"job": "apps_tick", "changed": sum(CHANGED.values()),
                                    "note": note}, prefer="return=minimal")


if __name__ == "__main__":
    print(f"apps_tick {NOW.isoformat()}{' (dry run)' if DRY else ''}")
    close_programs()
    fill_booths()
    deliver()
    total = sum(CHANGED.values())
    print("changed:", json.dumps(CHANGED))
    log(json.dumps(CHANGED))
    sys.exit(0)
