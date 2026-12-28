#!/usr/bin/env python3
"""ops_watch.py - read-only operations watchdog for Jax Vendor Events.

Checks the latest scheduled runs of the data and billing workflows through the
GitHub Actions API, then checks the public homepage and teaser feeds. Checks
the Stripe webhook host only when JVE_WEBHOOK_HEALTH_URL is configured.

Uses Python's standard library and HTTP GET only. It never writes to the
database and needs no Supabase or Stripe secrets. The optional GITHUB_TOKEN
only needs read access to Actions runs.

Exit status: 0 when every check passes (skips are allowed), 1 when any check
fails. Failures also print a GitHub Actions error annotation.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from email.utils import parsedate_to_datetime

try:
    from zoneinfo import ZoneInfo
    FEED_TZ = ZoneInfo("America/New_York")
except Exception:  # pragma: no cover - zoneinfo is part of Python 3.9+
    FEED_TZ = dt.timezone(dt.timedelta(hours=-5))

DEFAULT_REPO = "Jax-Vendor-Events/jaxvendorevents"
DEFAULT_BASE_URL = "https://jaxvendorevents.com/"
WEBHOOK_ENV = "JVE_WEBHOOK_HEALTH_URL"
GITHUB_API = "https://api.github.com"
USER_AGENT = "JveOpsWatch/1.0 (+https://jaxvendorevents.com/)"
MAX_BYTES = 5 * 1024 * 1024
TIMEOUT_SECONDS = 20
FEED_MAX_AGE_DAYS = 1
LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}

# workflow file, label, stale limit in minutes
WORKFLOWS = (
    ("find-new.yml", "find new events", 240),
    ("hourly-refresh.yml", "hourly refresh", 150),
    ("apps-tick.yml", "workspace tick", 150),
    ("stripe-reconcile.yml", "Stripe reconciliation", 150),
)

EVENT_REQUIRED_KEYS = (
    "id", "title", "next_date", "dates", "state", "url", "details_locked",
)
# Must match api/events.schema.json ($defs.event.properties); a unit test checks it.
EVENT_ALLOWED_KEYS = frozenset({
    "id", "title", "next_date", "dates", "end_date", "recurring", "schedule",
    "city", "county", "region", "state", "category", "booth_fee",
    "booth_fee_range", "application_deadline", "verified", "url",
    "details_locked",
})
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
IN_PROGRESS = {"queued", "in_progress", "waiting", "requested", "pending"}


class CheckError(Exception):
    """A check failed; the message is safe to print in a public log."""


@dataclass(frozen=True)
class Result:
    name: str
    state: str  # pass, fail, skip
    detail: str


@dataclass
class FetchResult:
    status: int
    headers: dict
    body: bytes


class SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Allow at most two redirects, only to the same site and a safe URL."""

    max_redirections = 2
    max_repeats = 2

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urljoin(req.full_url, newurl)
        try:
            validate_endpoint(target)
        except ValueError as exc:
            raise CheckError("unsafe redirect: " + str(exc)) from None
        if _site_key(req.full_url) != _site_key(target):
            raise CheckError("redirect to another site refused")
        return super().redirect_request(req, fp, code, msg, headers, target)


def _bare_host(host):
    host = (host or "").lower()
    return host[4:] if host.startswith("www.") else host


def _site_key(url):
    parts = urllib.parse.urlsplit(url)
    port = parts.port or (443 if parts.scheme == "https" else 80)
    return (parts.scheme, _bare_host(parts.hostname), port)


def default_opener():
    return urllib.request.build_opener(SafeRedirectHandler())


def validate_endpoint(url):
    """Require HTTPS, except loopback HTTP for local tests. No credentials."""
    if not isinstance(url, str) or not url:
        raise ValueError("endpoint URL is empty")
    if url != url.strip() or any(ord(c) <= 32 or ord(c) == 127 for c in url):
        raise ValueError("endpoint URL contains whitespace or control characters")
    try:
        parts = urllib.parse.urlsplit(url)
        parts.port  # raises ValueError for a malformed port
    except ValueError:
        raise ValueError("endpoint URL is malformed") from None
    if parts.scheme not in ("http", "https"):
        raise ValueError("endpoint URL must use https")
    host = (parts.hostname or "").lower()
    if not host:
        raise ValueError("endpoint URL has no host")
    if parts.scheme == "http" and host not in LOOPBACK_HOSTS:
        raise ValueError("endpoint URL must use https (http is allowed only for loopback tests)")
    if parts.username is not None or parts.password is not None:
        raise ValueError("endpoint URL must not contain credentials")
    if parts.fragment:
        raise ValueError("endpoint URL must not contain a fragment")
    return url


def redact_url(url):
    """A log-safe form: no credentials, query string, or fragment."""
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname or ""
        if ":" in host:
            host = "[" + host + "]"
        netloc = host
        if parts.port:
            netloc += ":" + str(parts.port)
        return urllib.parse.urlunsplit((parts.scheme, netloc, parts.path or "/", "", ""))
    except Exception:
        return "<invalid-url>"


def normalize_base_url(base_url):
    validate_endpoint(base_url)
    parts = urllib.parse.urlsplit(base_url)
    if parts.query or parts.fragment:
        raise ValueError("base URL must not contain a query or fragment")
    if not parts.path.endswith("/"):
        base_url += "/"
    return base_url


def _media_type(headers):
    raw = headers.get("content-type", "")
    return raw.split(";", 1)[0].strip().lower()


def _is_json_type(media_type):
    return media_type == "application/json" or media_type.endswith("+json")


def _decode_utf8(body, what):
    try:
        return body.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise CheckError("%s is not valid UTF-8" % what) from None


def _safe_net_error(reason):
    text = str(reason) if reason is not None else ""
    if not text or "timed out" in text.lower():
        return "timed out" if text else "network error"
    return text[:160]


def fetch(url, *, accept="*/*", headers=None, max_bytes=MAX_BYTES,
          timeout=TIMEOUT_SECONDS, opener=None):
    """GET one URL with a timeout, size cap, and validated redirects."""
    validate_endpoint(url)
    opener = opener or default_opener()
    send_headers = {"User-Agent": USER_AGENT, "Accept": accept}
    if headers:
        send_headers.update(headers)
    req = urllib.request.Request(url, method="GET", headers=send_headers)
    try:
        raw = opener.open(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        code = int(exc.code)
        try:
            body = exc.read(max_bytes + 1)
        except Exception:
            body = b""
        finally:
            try:
                exc.close()
            except Exception:
                pass
        if 300 <= code < 400:
            raise CheckError("redirect refused or limit exceeded (HTTP %d)" % code) from None
        hdrs = {str(k).lower(): str(v) for k, v in (exc.headers or {}).items()}
        return FetchResult(code, hdrs, body[:max_bytes])
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise CheckError("request failed: " + _safe_net_error(reason)) from None
    try:
        status = int(getattr(raw, "status", None) or raw.getcode())
        hdrs = {str(k).lower(): str(v) for k, v in (raw.headers or {}).items()}
        length = hdrs.get("content-length", "").strip()
        if length.isdigit() and int(length) > max_bytes:
            raise CheckError("response is too large (Content-Length %s bytes, limit %d)"
                             % (length, max_bytes))
        body = raw.read(max_bytes + 1)
        if len(body) > max_bytes:
            raise CheckError("response is too large (limit %d bytes)" % max_bytes)
        final_url = raw.geturl() or url
        validate_endpoint(final_url)
        return FetchResult(status, hdrs, body)
    finally:
        raw.close()


# ----------------------------------------------------------------- feeds

def _is_date(value):
    if not isinstance(value, str) or not DATE_RE.fullmatch(value):
        return False
    try:
        dt.date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _coerce_today(value=None):
    if value is None:
        return dt.datetime.now(FEED_TZ).date()
    if isinstance(value, dt.datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=dt.timezone.utc)
        return value.astimezone(FEED_TZ).date()
    if isinstance(value, dt.date):
        return value
    raise TypeError("today must be a date or datetime")


def _is_https_url(value):
    if not isinstance(value, str) or not value.strip():
        return False
    try:
        parts = urllib.parse.urlsplit(value)
    except ValueError:
        return False
    return parts.scheme == "https" and bool(parts.hostname)


def validate_json_feed(text, today=None):
    today = _coerce_today(today)
    try:
        data = json.loads(text)
    except (ValueError, TypeError) as exc:
        raise CheckError("not valid JSON: %s" % str(exc)[:120]) from None
    if not isinstance(data, dict):
        raise CheckError("top level is not a JSON object")
    missing = [k for k in ("name", "home", "count", "as_of", "events") if k not in data]
    if missing:
        raise CheckError("missing key(s): " + ", ".join(missing))
    events, count = data["events"], data["count"]
    if not isinstance(events, list):
        raise CheckError("events is not a list")
    if isinstance(count, bool) or not isinstance(count, int):
        raise CheckError("count is not an integer")
    if count != len(events):
        raise CheckError("count is %s but events has %d items" % (count, len(events)))
    if not events:
        raise CheckError("feed has no events")
    as_of_raw = data.get("as_of")
    if not _is_date(as_of_raw):
        raise CheckError("as_of is not a YYYY-MM-DD date")
    as_of = dt.date.fromisoformat(as_of_raw)
    age = (today - as_of).days
    if age < 0:
        raise CheckError("as_of %s is in the future (today is %s)" % (as_of_raw, today.isoformat()))
    if age > FEED_MAX_AGE_DAYS:
        raise CheckError("feed is stale: as_of %s is %d days old (limit %d day(s))"
                         % (as_of_raw, age, FEED_MAX_AGE_DAYS))
    for i, ev in enumerate(events):
        if not isinstance(ev, dict):
            raise CheckError("event %d is not an object" % i)
        missing = [k for k in EVENT_REQUIRED_KEYS if k not in ev]
        if missing:
            raise CheckError("event %d missing %s" % (i, ", ".join(missing)))
        unknown = sorted(set(ev) - EVENT_ALLOWED_KEYS)
        if unknown:
            raise CheckError("event %d has field(s) outside the public schema: %s"
                             % (i, ", ".join(unknown)))
        if ev.get("details_locked") is not True:
            raise CheckError("event %d details_locked is not true" % i)
        if ev.get("state") != "FL":
            raise CheckError("event %d state is not FL" % i)
        if not isinstance(ev.get("id"), str) or not ev["id"].strip():
            raise CheckError("event %d id is empty" % i)
        if not isinstance(ev.get("title"), str) or not ev["title"].strip():
            raise CheckError("event %d title is empty" % i)
        if not _is_date(ev.get("next_date")):
            raise CheckError("event %d next_date is not a YYYY-MM-DD date" % i)
        dates = ev.get("dates")
        if not isinstance(dates, list) or not dates:
            raise CheckError("event %d dates is empty" % i)
        if len(dates) > 12:
            raise CheckError("event %d dates has %d items (limit 12)" % (i, len(dates)))
        if not all(_is_date(d) for d in dates):
            raise CheckError("event %d dates has a value that is not YYYY-MM-DD" % i)
        if dates != sorted(dates):
            raise CheckError("event %d dates is not soonest first" % i)
        if dates[0] != ev["next_date"]:
            raise CheckError("event %d next_date is not the first date" % i)
        if dates[0] < today.isoformat():
            raise CheckError("event %d next_date %s is in the past (today is %s)"
                             % (i, dates[0], today.isoformat()))
        if not _is_https_url(ev.get("url")):
            raise CheckError("event %d url is not an https URL" % i)
        for key in ("end_date", "application_deadline"):
            if ev.get(key) is not None and not _is_date(ev[key]):
                raise CheckError("event %d %s is not YYYY-MM-DD or null" % (i, key))
    stamp = data.get("data_updated") or "unknown"
    return "%d events (data_updated=%s)" % (count, stamp)


def _ics_lines(text):
    lines = []
    for raw in text.lstrip("\ufeff").splitlines():
        if raw[:1] in (" ", "\t") and lines:
            lines[-1] += raw[1:]
        elif raw.strip():
            lines.append(raw.strip())
    return lines


def _ics_date(value):
    if not isinstance(value, str):
        return None
    m = re.fullmatch(r"(\d{8})(?:T\d{6}Z?)?", value.strip())
    if not m:
        return None
    try:
        return dt.datetime.strptime(m.group(1), "%Y%m%d").date()
    except ValueError:
        return None


def validate_ics(text, today=None):
    today = _coerce_today(today)
    lines = _ics_lines(text)
    if not lines:
        raise CheckError("ICS is empty")
    if lines[0] != "BEGIN:VCALENDAR":
        raise CheckError("ICS does not start with BEGIN:VCALENDAR")
    if lines[-1] != "END:VCALENDAR":
        raise CheckError("ICS does not end with END:VCALENDAR")
    stack = []
    events = 0
    current = None
    for number, line in enumerate(lines, 1):
        if line == "BEGIN:VCALENDAR":
            if stack:
                raise CheckError("ICS has a nested VCALENDAR")
            stack.append("VCALENDAR")
        elif line == "END:VCALENDAR":
            if stack != ["VCALENDAR"]:
                raise CheckError("ICS END:VCALENDAR does not close the VCALENDAR")
            stack.pop()
        elif line == "BEGIN:VEVENT":
            if stack != ["VCALENDAR"]:
                raise CheckError("ICS has a VEVENT outside the VCALENDAR")
            stack.append("VEVENT")
            current = {}
        elif line == "END:VEVENT":
            if stack != ["VCALENDAR", "VEVENT"]:
                raise CheckError("ICS END:VEVENT does not close a VEVENT")
            stack.pop()
            if "SUMMARY" not in current:
                raise CheckError("ICS VEVENT %d has no SUMMARY" % (events + 1))
            if "DTSTART" not in current:
                raise CheckError("ICS VEVENT %d has no DTSTART" % (events + 1))
            start = _ics_date(current["DTSTART"])
            if start is None:
                raise CheckError("ICS VEVENT %d DTSTART is not a date or timestamp" % (events + 1))
            if start < today:
                raise CheckError("ICS VEVENT %d DTSTART %s is in the past (today is %s)"
                                 % (events + 1, start.isoformat(), today.isoformat()))
            events += 1
            current = None
        elif stack == ["VCALENDAR", "VEVENT"]:
            prop, _, value = line.partition(":")
            name = prop.split(";", 1)[0].strip().upper()
            current[name] = value.strip()
        elif stack != ["VCALENDAR"]:
            raise CheckError("ICS line %d is outside the VCALENDAR: %s"
                             % (number, line[:40]))
    if stack:
        raise CheckError("ICS has an unclosed component")
    if events == 0:
        raise CheckError("ICS has no VEVENT")
    if not any(ln == "VERSION:2.0" for ln in lines):
        raise CheckError("ICS is missing VERSION:2.0")
    if not any(ln.startswith("PRODID:") for ln in lines):
        raise CheckError("ICS is missing PRODID")
    return "%d events" % events


def _rss_date(value):
    try:
        parsed = parsedate_to_datetime(value)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.date()
    except (TypeError, ValueError, IndexError, AttributeError):
        return None


def validate_rss(text, today=None):
    today = _coerce_today(today)
    raw = text.lstrip("\ufeff").strip()
    if not raw:
        raise CheckError("RSS is empty")
    upper = re.sub(r"<!--.*?-->", "", raw, flags=re.S).upper()
    if "<!DOCTYPE" in upper or "<!ENTITY" in upper:
        raise CheckError("RSS contains a DTD or entity declaration")
    try:
        root = ET.fromstring(raw.encode("utf-8"))
    except ET.ParseError as exc:
        raise CheckError("RSS XML is malformed: %s" % str(exc)[:120]) from None
    tag = root.tag.rsplit("}", 1)[-1].lower()
    if tag != "rss":
        raise CheckError("RSS root is <%s>, want <rss>" % tag)
    channel = root.find("channel")
    if channel is None:
        raise CheckError("RSS has no channel")
    title = channel.find("title")
    if title is None or not (title.text or "").strip():
        raise CheckError("RSS channel has no title")
    last = channel.find("lastBuildDate")
    if last is not None and (last.text or "").strip():
        if _rss_date(last.text.strip()) is None:
            raise CheckError("RSS channel has an invalid lastBuildDate")
    items = channel.findall("item")
    if not items:
        raise CheckError("RSS has no items")
    for i, item in enumerate(items):
        for field in ("title", "link", "description"):
            el = item.find(field)
            if el is None or not (el.text or "").strip():
                raise CheckError("RSS item %d is missing %s" % (i + 1, field))
        item_date = None
        pub = item.find("pubDate")
        if pub is not None and (pub.text or "").strip():
            item_date = _rss_date(pub.text.strip())
            if item_date is None:
                raise CheckError("RSS item %d has an invalid pubDate" % (i + 1))
        else:
            guid = item.find("guid")
            text_guid = (guid.text or "").strip() if guid is not None else ""
            m = re.search(r"(\d{4}-\d{2}-\d{2})$", text_guid)
            if m:
                if not _is_date(m.group(1)):
                    raise CheckError("RSS item %d guid date is invalid" % (i + 1))
                item_date = dt.date.fromisoformat(m.group(1))
        if item_date is not None and item_date < today:
            raise CheckError("RSS item %d date %s is in the past (today is %s)"
                             % (i + 1, item_date.isoformat(), today.isoformat()))
    return "%d items" % len(items)


def check_homepage(url, opener=None):
    try:
        resp = fetch(url, accept="text/html,application/xhtml+xml", opener=opener)
    except CheckError as exc:
        return Result("homepage", "fail", "%s (%s)" % (exc, redact_url(url)))
    except Exception as exc:
        return Result("homepage", "fail",
                      "check failed: %s (%s)" % (type(exc).__name__, redact_url(url)))
    if resp.status != 200:
        return Result("homepage", "fail", "HTTP %d from %s" % (resp.status, redact_url(url)))
    mtype = _media_type(resp.headers)
    if mtype not in ("text/html", "application/xhtml+xml"):
        return Result("homepage", "fail",
                      "Content-Type %s is not HTML (%s)" % (mtype or "missing", redact_url(url)))
    try:
        text = _decode_utf8(resp.body, "homepage")
    except CheckError as exc:
        return Result("homepage", "fail", str(exc))
    title = re.search(r"<title[^>]*>(.*?)</title>", text, re.I | re.S)
    shown = re.sub(r"\s+", " ", title.group(1)).strip() if title else ""
    if "jax vendor events" not in shown.lower():
        return Result("homepage", "fail",
                      "page title does not name Jax Vendor Events (%s)" % redact_url(url))
    return Result("homepage", "pass",
                  "HTTP 200, HTML title found (%d bytes)" % len(resp.body))


def _check_feed(url, name, accept, allowed_types, validator, opener=None, today=None):
    display = redact_url(url)
    try:
        resp = fetch(url, accept=accept, opener=opener)
        if resp.status != 200:
            return Result(name, "fail", "HTTP %d from %s" % (resp.status, display))
        mtype = _media_type(resp.headers)
        if mtype not in allowed_types:
            return Result(name, "fail",
                          "Content-Type %s is not allowed (%s)" % (mtype or "missing", display))
        text = _decode_utf8(resp.body, name)
        return Result(name, "pass", validator(text, today))
    except CheckError as exc:
        return Result(name, "fail", "%s (%s)" % (exc, display))
    except Exception as exc:
        return Result(name, "fail", "check failed: %s (%s)" % (type(exc).__name__, display))


def check_public_feeds(base_url, opener=None, now=None):
    base = normalize_base_url(base_url)
    today = _coerce_today(now)
    return [
        check_homepage(base, opener=opener),
        _check_feed(urllib.parse.urljoin(base, "api/events.json"),
                    "feed api/events.json", "application/json",
                    {"application/json"}, validate_json_feed, opener=opener, today=today),
    ] + [
        _check_feed(urllib.parse.urljoin(base, "feeds/events.ics"),
                    "feed feeds/events.ics", "text/calendar,text/plain",
                    {"text/calendar", "text/plain"}, validate_ics, opener=opener, today=today),
        _check_feed(urllib.parse.urljoin(base, "feeds/events.rss"),
                    "feed feeds/events.rss", "application/rss+xml,application/xml,text/xml",
                    {"application/rss+xml", "application/xml", "text/xml"},
                    validate_rss, opener=opener, today=today),
    ]


def check_webhook(url, opener=None):
    if not url or not url.strip():
        return Result("webhook health", "skip",
                      "%s is not configured; webhook host not checked" % WEBHOOK_ENV)
    url = url.strip()
    try:
        validate_endpoint(url)
    except ValueError as exc:
        return Result("webhook health", "fail",
                      "invalid %s: %s" % (WEBHOOK_ENV, exc))
    display = redact_url(url)
    try:
        resp = fetch(url, accept="application/json", opener=opener)
    except CheckError as exc:
        return Result("webhook health", "fail", "%s (%s)" % (exc, display))
    except Exception as exc:
        return Result("webhook health", "fail",
                      "check failed: %s (%s)" % (type(exc).__name__, display))
    if resp.status == 503:
        return Result("webhook health", "fail",
                      "HTTP 503 from %s: host is up but its signing secret is not configured" % display)
    if resp.status != 200:
        return Result("webhook health", "fail",
                      "HTTP %d from %s (want 200)" % (resp.status, display))
    mtype = _media_type(resp.headers)
    if not _is_json_type(mtype):
        return Result("webhook health", "fail",
                      "Content-Type %s from %s is not JSON; a static page cannot prove the webhook is configured"
                      % (mtype or "missing", display))
    try:
        data = json.loads(resp.body.decode("utf-8-sig"))
    except (ValueError, UnicodeDecodeError):
        return Result("webhook health", "fail", "JSON body from %s is malformed" % display)
    if not isinstance(data, dict) or data.get("configured") is not True:
        return Result("webhook health", "fail",
                      "JSON from %s does not say configured: true" % display)
    return Result("webhook health", "pass", "HTTP 200 and configured: true (%s)" % display)


# -------------------------------------------------------------- workflows

def _parse_time(raw):
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("missing timestamp")
    text = raw.strip()
    if text.endswith("Z") or text.endswith("z"):
        text = text[:-1] + "+00:00"
    try:
        value = dt.datetime.fromisoformat(text)
    except ValueError:
        raise ValueError("invalid timestamp") from None
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(dt.timezone.utc)


def _created_time(run):
    for key in ("created_at", "run_started_at", "updated_at"):
        value = run.get(key)
        if value:
            return _parse_time(value)
    raise ValueError("run has no timestamp")


def _parse_run_time(run, key):
    value = run.get(key)
    if not value:
        return None
    return _parse_time(value)


def _run_ref(run):
    rid = run.get("id")
    return "run #%s" % (rid if rid is not None else "?")


def evaluate_workflow_runs(label, runs, now, max_age_minutes):
    name = "workflow " + label
    if not isinstance(runs, list) or not runs:
        return Result(name, "fail", "no scheduled run found on main")
    objects = [r for r in runs if isinstance(r, dict)]
    if not objects:
        return Result(name, "fail", "GitHub API returned no run objects")
    stamped = []
    for run in objects:
        try:
            ts = _created_time(run)
        except ValueError as exc:
            return Result(name, "fail", "%s has an unusable time: %s" % (_run_ref(run), exc))
        stamped.append((ts, run))
    created, run = max(stamped, key=lambda pair: pair[0])
    status = str(run.get("status") or "").strip().lower()
    conclusion = str(run.get("conclusion") or "").strip().lower()
    ref = _run_ref(run)
    html_url = run.get("html_url")
    where = ""
    if isinstance(html_url, str) and html_url.startswith("https://github.com/"):
        where = " (%s)" % html_url
    if status in IN_PROGRESS:
        age = max(0.0, (now - created).total_seconds() / 60.0)
        if age > max_age_minutes:
            return Result(name, "fail",
                          "%s is still %s after %.0f min (stale limit %d min)%s"
                          % (ref, status, age, max_age_minutes, where))
        return Result(name, "pass",
                      "%s is %s (%.0f min old); not failed while under the %d min stale limit%s"
                      % (ref, status, age, max_age_minutes, where))
    if status == "completed":
        try:
            finished = _parse_run_time(run, "updated_at") or created
        except ValueError as exc:
            return Result(name, "fail", "%s has an unusable time: %s" % (ref, exc))
        when = finished.strftime("%Y-%m-%dT%H:%M:%SZ")
        if conclusion != "success":
            return Result(name, "fail",
                          "%s completed with %s at %s%s"
                          % (ref, conclusion or "no conclusion", when, where))
        age = max(0.0, (now - finished).total_seconds() / 60.0)
        if age > max_age_minutes:
            return Result(name, "fail",
                          "last scheduled success %s is %.0f min old (limit %d min, at %s)%s"
                          % (ref, age, max_age_minutes, when, where))
        return Result(name, "pass", "%s succeeded %.0f min ago (%s)%s" % (ref, age, when, where))
    return Result(name, "fail",
                  "%s has unexpected status %s (conclusion %s)%s"
                  % (ref, status or "missing", conclusion or "none", where))


def _repo_parts(repo):
    if not isinstance(repo, str) or not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9_.-]{1,100}", repo):
        raise ValueError("GITHUB_REPOSITORY must look like owner/name")
    owner, name = repo.split("/", 1)
    if owner in (".", "..") or name in (".", ".."):
        raise ValueError("GITHUB_REPOSITORY must look like owner/name")
    return owner, name


def fetch_workflow_runs(repo, token, filename, *, api_base=GITHUB_API,
                        opener=None, timeout=TIMEOUT_SECONDS):
    owner, name = _repo_parts(repo)
    validate_endpoint(api_base)
    query = urllib.parse.urlencode({"event": "schedule", "branch": "main", "per_page": "20"})
    url = "%s/repos/%s/%s/actions/workflows/%s/runs?%s" % (
        api_base.rstrip("/"),
        urllib.parse.quote(owner, safe=""),
        urllib.parse.quote(name, safe=""),
        urllib.parse.quote(filename, safe=""),
        query,
    )
    headers = {"X-GitHub-Api-Version": "2022-11-28"}
    if token:
        headers["Authorization"] = "Bearer " + token
    resp = fetch(url, accept="application/vnd.github+json", headers=headers,
                 timeout=timeout, opener=opener)
    if resp.status != 200:
        raise CheckError("GitHub API HTTP %d while reading %s runs" % (resp.status, filename))
    try:
        payload = json.loads(resp.body.decode("utf-8-sig"))
    except (ValueError, UnicodeDecodeError):
        raise CheckError("GitHub API returned invalid JSON for %s runs" % filename) from None
    if not isinstance(payload, dict) or not isinstance(payload.get("workflow_runs"), list):
        raise CheckError("GitHub API returned no workflow_runs list for %s" % filename)
    return payload["workflow_runs"]


# ------------------------------------------------------------------ main

def collect_checks(env=None, opener=None, now=None):
    env = os.environ if env is None else env
    opener = opener or default_opener()
    now = now or dt.datetime.now(dt.timezone.utc)
    results = []

    repo = str(env.get("GITHUB_REPOSITORY") or DEFAULT_REPO).strip()
    token = str(env.get("GITHUB_TOKEN") or "").strip()
    try:
        _repo_parts(repo)
    except ValueError as exc:
        results.append(Result("workflows", "fail", str(exc)))
    else:
        for filename, label, limit in WORKFLOWS:
            try:
                runs = fetch_workflow_runs(repo, token, filename, opener=opener)
                results.append(evaluate_workflow_runs(label, runs, now, limit))
            except CheckError as exc:
                results.append(Result("workflow " + label, "fail", str(exc)))
            except ValueError as exc:
                results.append(Result("workflow " + label, "fail", "invalid configuration: " + str(exc)))
            except Exception as exc:
                results.append(Result("workflow " + label, "fail",
                                      "check failed: " + type(exc).__name__))

    base_raw = str(env.get("JVE_BASE_URL") or DEFAULT_BASE_URL).strip()
    try:
        base = normalize_base_url(base_raw)
    except ValueError as exc:
        results.append(Result("feeds", "fail", "invalid JVE_BASE_URL: " + str(exc)))
    else:
        results.extend(check_public_feeds(base, opener=opener, now=now))

    results.append(check_webhook(str(env.get(WEBHOOK_ENV) or "").strip(), opener=opener))
    return results


def _annotation(text):
    return str(text).replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def main():
    results = collect_checks()
    passed = failed = skipped = 0
    for result in results:
        print("%-4s  %s: %s" % (result.state.upper(), result.name, result.detail), flush=True)
        if result.state == "fail":
            failed += 1
            print("::error title=ops-watch::" + _annotation(result.name + ": " + result.detail),
                  flush=True)
        elif result.state == "skip":
            skipped += 1
        else:
            passed += 1
    print("ops-watch: %d passed, %d failed, %d skipped" % (passed, failed, skipped), flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
