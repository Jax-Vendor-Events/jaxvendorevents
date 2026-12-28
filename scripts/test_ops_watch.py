#!/usr/bin/env python3
"""Unit tests for scripts/ops_watch.py. Standard library only.

Run: python3 scripts/test_ops_watch.py
"""
import contextlib
import datetime as dt
import io
import json
import os
import sys
import unittest
import urllib.error
import urllib.parse
import urllib.request
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import ops_watch as ow

NOW = dt.datetime(2026, 12, 22, 12, 0, 0, tzinfo=dt.timezone.utc)
FEED_TODAY = dt.date(2026, 12, 22)
WEBHOOK_URL = "https://hooks.example.test/stripe/webhook"


def stamp(minutes_ago):
    return (NOW - dt.timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


def fake_run(status="completed", conclusion="success", minutes_ago=10, **extra):
    when = stamp(minutes_ago)
    run = {
        "id": 12345,
        "status": status,
        "conclusion": conclusion,
        "created_at": when,
        "updated_at": when,
        "html_url": "https://github.com/Jax-Vendor-Events/jaxvendorevents/actions/runs/12345",
    }
    run.update(extra)
    return run


def valid_event(**overrides):
    event = {
        "id": "evt-1",
        "title": "Holiday market · Jacksonville",
        "next_date": "2026-12-23",
        "dates": ["2026-12-23"],
        "end_date": None,
        "recurring": False,
        "schedule": None,
        "city": "Jacksonville",
        "county": "Duval",
        "region": "Northeast",
        "state": "FL",
        "category": None,
        "booth_fee": None,
        "booth_fee_range": "unknown",
        "application_deadline": None,
        "verified": False,
        "url": "https://jaxvendorevents.com/#e=evt-1",
        "details_locked": True,
    }
    event.update(overrides)
    return event


def feed_json(events=None, **top):
    events = [valid_event()] if events is None else events
    doc = {
        "name": "Jax Vendor Events public event feed",
        "home": "https://jaxvendorevents.com/",
        "as_of": "2026-12-22",
        "count": len(events),
        "events": events,
    }
    doc.update(top)
    return json.dumps(doc)


def read_repo(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8", newline="") as f:
        return f.read()


def real_feed_today():
    doc = json.loads(read_repo("api", "events.json"))
    return dt.date.fromisoformat(doc["as_of"])


class FakeResponse:
    def __init__(self, status=200, body=b"", headers=None, url="https://example.test/"):
        self.status = status
        self.headers = headers or {}
        self._body = body
        self._url = url

    def read(self, n=-1):
        if n is None or n < 0:
            data, self._body = self._body, b""
            return data
        data, self._body = self._body[:n], self._body[n:]
        return data

    def geturl(self):
        return self._url

    def getcode(self):
        return self.status

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


class FakeOpener:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, req, timeout=None):
        self.requests.append(req)
        item = self.responses.pop(0) if self.responses else FakeResponse(500)
        if isinstance(item, Exception):
            raise item
        return item


def http_error(code, body=b"", headers=None, url="https://example.test/"):
    return urllib.error.HTTPError(url, code, "error", headers or {}, io.BytesIO(body))


class WorkflowTests(unittest.TestCase):
    def test_missing_run_fails(self):
        result = ow.evaluate_workflow_runs("hourly refresh", [], NOW, 150)
        self.assertEqual(result.state, "fail")
        self.assertIn("no scheduled run", result.detail)

    def test_stale_success_fails(self):
        stale = ow.evaluate_workflow_runs("hourly refresh", [fake_run(minutes_ago=200)], NOW, 150)
        self.assertEqual(stale.state, "fail")
        self.assertIn("old", stale.detail)
        fresh = ow.evaluate_workflow_runs("hourly refresh", [fake_run(minutes_ago=20)], NOW, 150)
        self.assertEqual(fresh.state, "pass")
        finished_stale = ow.evaluate_workflow_runs(
            "hourly refresh",
            [fake_run(created_at=stamp(20), updated_at=stamp(200))],
            NOW, 150)
        self.assertEqual(finished_stale.state, "fail")

    def test_failed_latest_run_fails_even_with_older_success(self):
        runs = [
            fake_run(id=2, conclusion="failure", minutes_ago=5),
            fake_run(id=1, conclusion="success", minutes_ago=15),
        ]
        result = ow.evaluate_workflow_runs("find new events", runs, NOW, 240)
        self.assertEqual(result.state, "fail")
        self.assertIn("failure", result.detail)

    def test_in_progress_run_passes_only_while_fresh(self):
        recent = ow.evaluate_workflow_runs(
            "workspace tick",
            [fake_run(status="in_progress", conclusion=None, minutes_ago=10)],
            NOW, 150)
        self.assertEqual(recent.state, "pass")
        self.assertIn("in_progress", recent.detail)
        stuck = ow.evaluate_workflow_runs(
            "workspace tick",
            [fake_run(status="in_progress", conclusion=None,
                      created_at=stamp(200), updated_at=stamp(5))],
            NOW, 150)
        self.assertEqual(stuck.state, "fail")
        self.assertIn("still in_progress", stuck.detail)

    def test_newest_run_selected_by_created_time(self):
        old_running = fake_run(id=1, status="in_progress", conclusion=None,
                               created_at=stamp(300), updated_at=stamp(5))
        new_failed = fake_run(id=2, conclusion="failure",
                              created_at=stamp(10), updated_at=stamp(10))
        result = ow.evaluate_workflow_runs("hourly refresh", [old_running, new_failed], NOW, 150)
        self.assertEqual(result.state, "fail")
        self.assertIn("run #2", result.detail)
        self.assertIn("failure", result.detail)

    def test_queued_and_unexpected_statuses(self):
        queued = ow.evaluate_workflow_runs(
            "workspace tick",
            [fake_run(status="queued", conclusion=None, minutes_ago=10)],
            NOW, 150)
        self.assertEqual(queued.state, "pass")
        self.assertIn("queued", queued.detail)
        queued_stuck = ow.evaluate_workflow_runs(
            "workspace tick",
            [fake_run(status="queued", conclusion=None,
                      created_at=stamp(200), updated_at=stamp(1))],
            NOW, 150)
        self.assertEqual(queued_stuck.state, "fail")
        for conclusion in ("cancelled", "timed_out", "skipped"):
            with self.subTest(conclusion=conclusion):
                result = ow.evaluate_workflow_runs(
                    "find new events", [fake_run(conclusion=conclusion)], NOW, 240)
                self.assertEqual(result.state, "fail")
                self.assertIn(conclusion, result.detail)
        weird = ow.evaluate_workflow_runs(
            "find new events", [fake_run(status="wat", conclusion=None)], NOW, 240)
        self.assertEqual(weird.state, "fail")
        self.assertIn("unexpected status", weird.detail)
        bad_time = ow.evaluate_workflow_runs(
            "find new events", [fake_run(created_at="not-a-time")], NOW, 240)
        self.assertEqual(bad_time.state, "fail")
        self.assertIn("unusable time", bad_time.detail)
        bad_updated = ow.evaluate_workflow_runs(
            "find new events", [fake_run(updated_at="not-a-time")], NOW, 240)
        self.assertEqual(bad_updated.state, "fail")
        self.assertIn("unusable time", bad_updated.detail)

    def test_fetch_workflow_runs_request_and_errors(self):
        body = json.dumps({"workflow_runs": [fake_run()]}).encode("utf-8")
        opener = FakeOpener([
            FakeResponse(200, body, {"content-type": "application/json"}),
            http_error(403, b"{}"),
            FakeResponse(200, b"not json", {"content-type": "application/json"}),
            FakeResponse(200, b"{}", {"content-type": "application/json"}),
        ])
        runs = ow.fetch_workflow_runs(
            "Jax-Vendor-Events/jaxvendorevents", "tok", "find-new.yml",
            api_base="https://api.github.test", opener=opener)
        self.assertEqual(len(runs), 1)
        req = opener.requests[0]
        parts = urllib.parse.urlsplit(req.full_url)
        self.assertEqual((parts.scheme, parts.netloc, parts.path),
                         ("https", "api.github.test",
                          "/repos/Jax-Vendor-Events/jaxvendorevents/actions/workflows/find-new.yml/runs"))
        self.assertEqual(urllib.parse.parse_qs(parts.query),
                         {"event": ["schedule"], "branch": ["main"], "per_page": ["20"]})
        self.assertEqual(req.get_header("Authorization"), "Bearer tok")
        self.assertEqual(req.get_header("Accept"), "application/vnd.github+json")
        self.assertEqual(req.get_method(), "GET")

        with self.assertRaises(ow.CheckError) as ctx:
            ow.fetch_workflow_runs("Jax-Vendor-Events/jaxvendorevents", "tok", "find-new.yml",
                                   api_base="https://api.github.test", opener=opener)
        self.assertIn("HTTP 403", str(ctx.exception))
        with self.assertRaises(ow.CheckError):
            ow.fetch_workflow_runs("Jax-Vendor-Events/jaxvendorevents", "tok", "find-new.yml",
                                   api_base="https://api.github.test", opener=opener)
        with self.assertRaises(ow.CheckError):
            ow.fetch_workflow_runs("Jax-Vendor-Events/jaxvendorevents", "tok", "find-new.yml",
                                   api_base="https://api.github.test", opener=opener)
        with self.assertRaises(ValueError):
            ow.fetch_workflow_runs("not a repo", "tok", "find-new.yml",
                                   api_base="https://api.github.test", opener=opener)


class FeedTests(unittest.TestCase):
    def test_real_feeds_and_allowlist_matches_schema(self):
        today = real_feed_today()
        self.assertIn("events", ow.validate_json_feed(read_repo("api", "events.json"), today=today))
        self.assertIn("events", ow.validate_ics(read_repo("feeds", "events.ics"), today=today))
        self.assertIn("items", ow.validate_rss(read_repo("feeds", "events.rss"), today=today))
        schema = json.loads(read_repo("api", "events.schema.json"))["$defs"]["event"]
        self.assertIs(schema.get("additionalProperties"), False)
        self.assertEqual(set(ow.EVENT_ALLOWED_KEYS), set(schema["properties"]))
        self.assertEqual(set(ow.EVENT_REQUIRED_KEYS), set(schema["required"]))

    def test_json_feed_rejects_private_fields_and_bad_values(self):
        self.assertIn("events", ow.validate_json_feed(feed_json(), today=FEED_TODAY))
        with self.assertRaises(ow.CheckError):
            ow.validate_json_feed(feed_json(count=2), today=FEED_TODAY)
        missing = valid_event()
        del missing["url"]
        with self.assertRaises(ow.CheckError):
            ow.validate_json_feed(feed_json([missing]), today=FEED_TODAY)
        bad_fields = [
            ("venue", "secret"),
            ("venue_name", "secret"),
            ("organizer_email", "secret"),
            ("details_locked", False),
            ("state", "GA"),
            ("id", " "),
            ("title", ""),
            ("next_date", ""),
            ("next_date", "2026-13-40"),
            ("next_date", 20261223),
            ("dates", []),
            ("dates", ["2026-12-23", "bad"]),
            ("dates", [123]),
            ("dates", ["2026-12-30", "2026-12-23"]),
            ("dates", ["2026-12-23"] * 13),
            ("url", ""),
            ("url", "http://jaxvendorevents.com/#e=evt-1"),
            ("end_date", "not-a-date"),
            ("application_deadline", "2026-02-30"),
        ]
        for key, value in bad_fields:
            with self.subTest(key=key, value=value):
                with self.assertRaises(ow.CheckError):
                    ow.validate_json_feed(feed_json([valid_event(**{key: value})]), today=FEED_TODAY)
        mismatch = valid_event(next_date="2026-12-24")
        with self.assertRaises(ow.CheckError):
            ow.validate_json_feed(feed_json([mismatch]), today=FEED_TODAY)

    def test_json_feed_checks_freshness_and_future_dates(self):
        with self.assertRaises(ow.CheckError) as ctx:
            ow.validate_json_feed(feed_json(as_of="2026-12-20"), today=FEED_TODAY)
        self.assertIn("stale", str(ctx.exception))
        with self.assertRaises(ow.CheckError) as ctx:
            ow.validate_json_feed(feed_json(as_of="2026-12-23"), today=FEED_TODAY)
        self.assertIn("future", str(ctx.exception))
        without_as_of = json.loads(feed_json())
        del without_as_of["as_of"]
        with self.assertRaises(ow.CheckError):
            ow.validate_json_feed(json.dumps(without_as_of), today=FEED_TODAY)
        past = valid_event(next_date="2026-12-21", dates=["2026-12-21"])
        with self.assertRaises(ow.CheckError) as ctx:
            ow.validate_json_feed(feed_json([past]), today=FEED_TODAY)
        self.assertIn("past", str(ctx.exception))
        today_event = valid_event(next_date="2026-12-22", dates=["2026-12-22"])
        self.assertIn("events", ow.validate_json_feed(feed_json([today_event]), today=FEED_TODAY))
        one_day_old = valid_event(next_date="2026-12-23", dates=["2026-12-23"])
        self.assertIn("events", ow.validate_json_feed(
            feed_json([one_day_old], as_of="2026-12-21"), today=FEED_TODAY))

    def test_ics_validation_rules(self):
        base = ("BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Jax//Test//EN\n"
                "BEGIN:VEVENT\nSUMMARY:X\nDTSTART;VALUE=DATE:20261223\n"
                "END:VEVENT\nEND:VCALENDAR\n")
        self.assertEqual(ow.validate_ics(base, today=FEED_TODAY), "1 events")
        folded = ("BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Jax//Test//EN\n"
                  "BEGIN:VEVENT\nSUMMARY:Long\n title\nDTSTART:20261223\n"
                  "END:VEVENT\nEND:VCALENDAR\n")
        self.assertEqual(ow.validate_ics(folded, today=FEED_TODAY), "1 events")
        header = "BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Jax//Test//EN\n"
        event = "BEGIN:VEVENT\nSUMMARY:X\nDTSTART:20261223\nEND:VEVENT\n"
        bad_docs = [
            "BEGIN:VCALENDAR\nEND:VCALENDAR\n",
            "BEGIN:VCALENDAR\nBEGIN:VCALENDAR\nEND:VCALENDAR\nEND:VCALENDAR\n",
            header + "BEGIN:VEVENT\nEND:VEVENT\nEND:VCALENDAR\n",
            header + "SUMMARY:X\nDTSTART:20261223\nEND:VEVENT\nEND:VCALENDAR\n",
            "BEGIN:VCALENDAR\nPRODID:x\n" + event + "END:VCALENDAR\n",
            "BEGIN:VCALENDAR\nVERSION:2.0\n" + event + "END:VCALENDAR\n",
            header + "BEGIN:VEVENT\nDTSTART:20261223\nEND:VEVENT\nEND:VCALENDAR\n",
            header + "BEGIN:VEVENT\nSUMMARY:X\nEND:VEVENT\nEND:VCALENDAR\n",
            header + event + "END:VEVENT\nEND:VCALENDAR\n",
            header + event,
        ]
        for doc in bad_docs:
            with self.subTest(doc=doc[:60]):
                with self.assertRaises(ow.CheckError):
                    ow.validate_ics(doc, today=FEED_TODAY)
        past = header + "BEGIN:VEVENT\nSUMMARY:X\nDTSTART;VALUE=DATE:20261221\nEND:VEVENT\nEND:VCALENDAR\n"
        with self.assertRaises(ow.CheckError) as ctx:
            ow.validate_ics(past, today=FEED_TODAY)
        self.assertIn("past", str(ctx.exception))
        today_doc = header + "BEGIN:VEVENT\nSUMMARY:X\nDTSTART;VALUE=DATE:20261222\nEND:VEVENT\nEND:VCALENDAR\n"
        self.assertEqual(ow.validate_ics(today_doc, today=FEED_TODAY), "1 events")
        invalid = header + "BEGIN:VEVENT\nSUMMARY:X\nDTSTART:nope\nEND:VEVENT\nEND:VCALENDAR\n"
        with self.assertRaises(ow.CheckError):
            ow.validate_ics(invalid, today=FEED_TODAY)

    def test_rss_validation_rules(self):
        good = ("<rss><channel><title>t</title><item><title>a</title>"
                "<link>https://x</link><description>d</description></item>"
                "</channel></rss>")
        self.assertEqual(ow.validate_rss(good, today=FEED_TODAY), "1 items")
        commented = "<!-- <!DOCTYPE rss> -->" + good
        self.assertEqual(ow.validate_rss(commented, today=FEED_TODAY), "1 items")
        bad_docs = [
            "",
            "<rss><channel></channel></rss>",
            "<rss><channel><title>t</title></channel></rss>",
            "<rss><channel><title>t</title><item><title>a</title></item></channel></rss>",
            "<rss><channel><title>t</title>",
            "<?xml version=\"1.0\"?><!DOCTYPE rss [<!ENTITY x \"y\">]>" + good,
            "<!ENTITY x \"y\">" + good,
            "<feed><channel><title>t</title></channel></feed>",
        ]
        for doc in bad_docs:
            with self.subTest(doc=doc[:60]):
                with self.assertRaises(ow.CheckError):
                    ow.validate_rss(doc, today=FEED_TODAY)
        stale = ("<rss><channel><title>t</title><item><title>a</title>"
                 "<link>https://x</link><description>d</description>"
                 "<guid isPermaLink=\"false\">jve-evt-1-2026-12-21</guid>"
                 "</item></channel></rss>")
        with self.assertRaises(ow.CheckError) as ctx:
            ow.validate_rss(stale, today=FEED_TODAY)
        self.assertIn("past", str(ctx.exception))
        future = stale.replace("2026-12-21", "2026-12-23")
        self.assertEqual(ow.validate_rss(future, today=FEED_TODAY), "1 items")
        pub_stale = good.replace(
            "<description>d</description>",
            "<description>d</description><pubDate>Mon, 21 Dec 2026 12:00:00 +0000</pubDate>")
        with self.assertRaises(ow.CheckError):
            ow.validate_rss(pub_stale, today=FEED_TODAY)


class EndpointTests(unittest.TestCase):
    def test_endpoint_validation_blocks_unsafe_urls(self):
        ow.validate_endpoint("https://jaxvendorevents.com/")
        ow.validate_endpoint("http://127.0.0.1:8080/health")
        for bad in (
            "",
            "http://jaxvendorevents.com/",
            "ftp://jaxvendorevents.com/",
            "https://user:pw@jaxvendorevents.com/",
            "https://jaxvendorevents.com/#fragment",
            "https://jax vendorevents.com/",
            "https://jaxvendorevents.com:notaport/",
        ):
            with self.assertRaises(ValueError):
                ow.validate_endpoint(bad)
        with self.assertRaises(ValueError):
            ow.normalize_base_url("https://jaxvendorevents.com/?a=1")
        self.assertEqual(
            ow.redact_url("https://user:pw@jaxvendorevents.com/a?x=1#f"),
            "https://jaxvendorevents.com/a")

    def test_fetch_limits_and_errors(self):
        result = ow.fetch("https://jaxvendorevents.com/", opener=FakeOpener([
            http_error(503, b'{"configured": false}'),
        ]))
        self.assertEqual(result.status, 503)
        self.assertEqual(result.body, b'{"configured": false}')

        for opener in (
            FakeOpener([FakeResponse(200, b"x" * 11, {}, url="https://jaxvendorevents.com/")]),
            FakeOpener([FakeResponse(200, b"", {"content-length": "11"},
                                     url="https://jaxvendorevents.com/")]),
        ):
            with self.assertRaises(ow.CheckError) as ctx:
                ow.fetch("https://jaxvendorevents.com/", opener=opener, max_bytes=10)
            self.assertIn("large", str(ctx.exception))
        with self.assertRaises(ow.CheckError):
            ow.fetch("https://jaxvendorevents.com/", opener=FakeOpener([
                urllib.error.URLError("timed out"),
            ]))
        with self.assertRaises(ow.CheckError):
            ow.fetch("https://jaxvendorevents.com/", opener=FakeOpener([
                TimeoutError("timed out"),
            ]))
        with self.assertRaises(ow.CheckError) as ctx:
            ow.fetch("https://jaxvendorevents.com/", opener=FakeOpener([
                http_error(302, b""),
            ]))
        self.assertIn("redirect", str(ctx.exception))
        with self.assertRaises(ValueError):
            ow.fetch("https://jaxvendorevents.com/", opener=FakeOpener([
                FakeResponse(200, b"ok", {"content-type": "text/html"},
                             url="http://evil.example/"),
            ]))

    def test_redirect_handler_rules(self):
        handler = ow.SafeRedirectHandler()
        self.assertEqual(handler.max_redirections, 2)
        req = urllib.request.Request("https://jaxvendorevents.com/a")
        req.timeout = 20
        fp = io.BytesIO(b"")
        same_site = handler.redirect_request(
            req, fp, 302, "Found", {}, "https://www.jaxvendorevents.com/b")
        self.assertEqual(same_site.full_url, "https://www.jaxvendorevents.com/b")
        local = urllib.request.Request("http://127.0.0.1:8080/a")
        local.timeout = 20
        allowed = handler.redirect_request(
            local, fp, 302, "Found", {}, "http://127.0.0.1:8080/b")
        self.assertEqual(allowed.full_url, "http://127.0.0.1:8080/b")
        for source, target in (
            (req, "https://evil.example/x"),
            (req, "http://jaxvendorevents.com/x"),
            (req, "https://user:pw@jaxvendorevents.com/x"),
            (req, "https://jaxvendorevents.com:8443/x"),
            (local, "http://127.0.0.1:9090/b"),
        ):
            with self.subTest(target=target):
                with self.assertRaises(ow.CheckError):
                    handler.redirect_request(req if source is req else local, fp,
                                             302, "Found", {}, target)

        class Parent:
            def open(self, new_req, timeout=None):
                new_req.timeout = timeout
                return new_req

        handler.parent = Parent()
        r1 = handler.http_error_302(req, io.BytesIO(b""), 302, "Found", {"location": "/b"})
        r2 = handler.http_error_302(r1, io.BytesIO(b""), 302, "Found", {"location": "/c"})
        self.assertEqual(r2.full_url, "https://jaxvendorevents.com/c")
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            handler.http_error_302(r2, io.BytesIO(b""), 302, "Found", {"location": "/d"})
        self.assertEqual(ctx.exception.code, 302)
        with self.assertRaises(ow.CheckError):
            handler.http_error_302(req, io.BytesIO(b""), 302, "Found",
                                   {"location": "https://evil.example/x"})

    def test_feed_checks_require_status_and_content_type(self):
        html = b"<html><head><title>Jax Vendor Events</title></head><body>ok</body></html>"
        opener = FakeOpener([
            FakeResponse(200, html, {"content-type": "text/html; charset=utf-8"}),
            FakeResponse(200, read_repo("api", "events.json").encode("utf-8"),
                         {"content-type": "text/html"}),
            FakeResponse(200, read_repo("feeds", "events.ics").encode("utf-8"),
                         {"content-type": "text/calendar"}),
            FakeResponse(200, read_repo("feeds", "events.rss").encode("utf-8"),
                         {"content-type": "application/json"}),
        ])
        feed_day = real_feed_today()
        feed_now = dt.datetime.combine(feed_day, dt.time(17, 0), tzinfo=dt.timezone.utc)
        results = ow.check_public_feeds("https://jaxvendorevents.com/", opener=opener, now=feed_now)
        self.assertEqual([r.state for r in results], ["pass", "fail", "pass", "fail"])
        self.assertIn("Content-Type", results[1].detail)
        self.assertIn("Content-Type", results[3].detail)

        failures = FakeOpener([FakeResponse(503, b"", {}) for _ in range(4)])
        results = ow.check_public_feeds("https://jaxvendorevents.com/", opener=failures, now=feed_now)
        self.assertEqual([r.state for r in results], ["fail", "fail", "fail", "fail"])
        self.assertTrue(all("HTTP 503" in r.detail for r in results))

    def test_feed_checks_reject_stale_and_past_dates(self):
        html = b"<html><head><title>Jax Vendor Events</title></head><body>ok</body></html>"
        ics = ("BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Jax//Test//EN\n"
               "BEGIN:VEVENT\nSUMMARY:X\nDTSTART;VALUE=DATE:20261223\n"
               "END:VEVENT\nEND:VCALENDAR\n")
        rss = ("<rss><channel><title>t</title><item><title>a</title>"
               "<link>https://x</link><description>d</description>"
               "<guid isPermaLink=\"false\">jve-evt-1-2026-12-23</guid>"
               "</item></channel></rss>")
        now = dt.datetime(2026, 12, 22, 17, 0, tzinfo=dt.timezone.utc)
        stale_json = feed_json(as_of="2026-12-20")
        opener = FakeOpener([
            FakeResponse(200, html, {"content-type": "text/html"}),
            FakeResponse(200, stale_json.encode("utf-8"), {"content-type": "application/json"}),
            FakeResponse(200, ics.encode("utf-8"), {"content-type": "text/calendar"}),
            FakeResponse(200, rss.encode("utf-8"), {"content-type": "application/xml"}),
        ])
        results = ow.check_public_feeds("https://jaxvendorevents.com/", opener=opener, now=now)
        self.assertEqual([r.state for r in results], ["pass", "fail", "pass", "pass"])
        self.assertIn("stale", results[1].detail)

        past_json = feed_json([valid_event(next_date="2026-12-21", dates=["2026-12-21"])])
        opener = FakeOpener([
            FakeResponse(200, html, {"content-type": "text/html"}),
            FakeResponse(200, past_json.encode("utf-8"), {"content-type": "application/json"}),
            FakeResponse(200, ics.encode("utf-8"), {"content-type": "text/calendar"}),
            FakeResponse(200, rss.encode("utf-8"), {"content-type": "application/xml"}),
        ])
        results = ow.check_public_feeds("https://jaxvendorevents.com/", opener=opener, now=now)
        self.assertEqual([r.state for r in results], ["pass", "fail", "pass", "pass"])
        self.assertIn("past", results[1].detail)

    def test_homepage_requires_html_and_title(self):
        wrong_type = FakeOpener([
            FakeResponse(200, b"{}", {"content-type": "application/json"}),
        ])
        self.assertEqual(
            ow.check_homepage("https://jaxvendorevents.com/", opener=wrong_type).state, "fail")
        wrong_title = FakeOpener([
            FakeResponse(200, b"<html><head><title>Other</title></head></html>",
                         {"content-type": "text/html"}),
        ])
        self.assertEqual(
            ow.check_homepage("https://jaxvendorevents.com/", opener=wrong_title).state, "fail")


class WebhookAndCliTests(unittest.TestCase):
    def test_webhook_health_is_skipped_unless_configured(self):
        skipped = ow.check_webhook("", opener=FakeOpener([]))
        self.assertEqual((skipped.state, skipped.name), ("skip", "webhook health"))

        healthy = ow.check_webhook(WEBHOOK_URL, opener=FakeOpener([
            FakeResponse(200, b'{"configured": true}',
                         {"content-type": "application/json; charset=utf-8"}),
        ]))
        self.assertEqual(healthy.state, "pass")

        missing_secret = ow.check_webhook(WEBHOOK_URL, opener=FakeOpener([
            http_error(503, b'{"configured": false}', {"content-type": "application/json"}),
        ]))
        self.assertEqual(missing_secret.state, "fail")
        self.assertIn("503", missing_secret.detail)

        static_page = ow.check_webhook(WEBHOOK_URL, opener=FakeOpener([
            FakeResponse(200, b"<html>ok</html>", {"content-type": "text/html"}),
        ]))
        self.assertEqual(static_page.state, "fail")

        not_configured = ow.check_webhook(WEBHOOK_URL, opener=FakeOpener([
            FakeResponse(200, b'{"configured": false}', {"content-type": "application/json"}),
        ]))
        self.assertEqual(not_configured.state, "fail")

        bad_json = ow.check_webhook(WEBHOOK_URL, opener=FakeOpener([
            FakeResponse(200, b"not json", {"content-type": "application/json"}),
        ]))
        self.assertEqual(bad_json.state, "fail")

        redirect = ow.check_webhook(WEBHOOK_URL, opener=FakeOpener([
            ow.CheckError("redirect to another site refused"),
        ]))
        self.assertEqual(redirect.state, "fail")

        insecure = ow.check_webhook("http://hooks.example.test/stripe/webhook")
        self.assertEqual(insecure.state, "fail")

    def test_collect_checks_wires_webhook_skip_and_configured(self):
        with mock.patch.object(ow, "fetch_workflow_runs", return_value=[fake_run()]) as fetch_runs:
            with mock.patch.object(
                    ow, "check_public_feeds",
                    return_value=[ow.Result("homepage", "pass", "ok")]):
                skipped = ow.collect_checks(
                    env={"GITHUB_REPOSITORY": "a/b"}, opener=FakeOpener([]), now=NOW)
                configured = ow.collect_checks(
                    env={"GITHUB_REPOSITORY": "a/b", ow.WEBHOOK_ENV: WEBHOOK_URL},
                    opener=FakeOpener([
                        FakeResponse(200, b'{"configured": true}',
                                     {"content-type": "application/json"}),
                    ]),
                    now=NOW)
        self.assertEqual(fetch_runs.call_count, 8)
        self.assertEqual(len(skipped), 6)
        self.assertEqual((skipped[-1].name, skipped[-1].state), ("webhook health", "skip"))
        self.assertEqual((configured[-1].name, configured[-1].state), ("webhook health", "pass"))

        invalid = ow.collect_checks(
            env={"GITHUB_REPOSITORY": "../bad"}, opener=FakeOpener([]), now=NOW)
        self.assertEqual(invalid[0].state, "fail")
        self.assertIn("owner/name", invalid[0].detail)

    def test_main_reports_failures_and_exit_code(self):
        results = [
            ow.Result("feed api/events.json", "fail", "bad 100%\nnext"),
            ow.Result("homepage", "pass", "ok"),
            ow.Result("webhook health", "skip", "off"),
        ]
        buf = io.StringIO()
        with mock.patch.object(ow, "collect_checks", return_value=results):
            with contextlib.redirect_stdout(buf):
                code = ow.main()
        self.assertEqual(code, 1)
        output = buf.getvalue()
        self.assertIn("::error title=ops-watch::feed api/events.json: bad 100%25%0Anext", output)
        self.assertIn("ops-watch: 1 passed, 1 failed, 1 skipped", output)

        buf = io.StringIO()
        with mock.patch.object(
                ow, "collect_checks",
                return_value=[ow.Result("homepage", "pass", "ok"),
                              ow.Result("webhook health", "skip", "off")]):
            with contextlib.redirect_stdout(buf):
                code = ow.main()
        self.assertEqual(code, 0)
        self.assertNotIn("::error", buf.getvalue())
        self.assertIn("ops-watch: 1 passed, 0 failed, 1 skipped", buf.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)
