#!/usr/bin/env python3
"""Unit tests for the scheduled jobs scripts/find_new.py and scripts/apps_tick.py.

Standard library only. Run: python3 scripts/test_scheduled_jobs.py
"""
import contextlib
import datetime as dt
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import apps_tick as at
import find_new as fn


class FindNewSourceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.events_path = os.path.join(self.tmp.name, "events.json")
        self.seen_path = os.path.join(self.tmp.name, "finder_seen.json")
        with open(self.events_path, "w", encoding="utf-8") as f:
            json.dump({"events": [{
                "id": "seed", "name": "Existing Event", "dates": ["2026-12-30"],
                "county": "Duval", "city": "Jacksonville",
                "source": "https://seed.example/event",
            }]}, f)
        for name, value in (("JSON_PATH", self.events_path), ("SEEN_PATH", self.seen_path)):
            patcher = mock.patch.object(fn, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_main(self, sources, argv=None):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(fn, "SOURCES", sources):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = fn.main(argv or ["--today", "2026-12-22", "--dry-run"])
        return code, out.getvalue(), err.getvalue()

    def test_every_source_failing_fails_the_run(self):
        calls = []

        def boom():
            calls.append("called")
            raise RuntimeError("blocked")

        with open(self.events_path, encoding="utf-8") as f:
            before = f.read()
        code, out, err = self.run_main(
            [("source-a", boom), ("source-b", boom)],
            argv=["--today", "2026-12-22"])
        self.assertEqual(code, 1)
        self.assertEqual(calls, ["called", "called"])
        self.assertIn("every event source failed", err)
        self.assertIn("source-a", err)
        self.assertIn("source-b", err)
        self.assertFalse(os.path.exists(self.seen_path))
        with open(self.events_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), before)

    def test_one_healthy_source_keeps_the_run_successful(self):
        def boom():
            raise RuntimeError("blocked")

        code, out, err = self.run_main([("bad", boom), ("good", lambda: [])])
        self.assertEqual(code, 0, err)
        self.assertIn("bad: FAILED blocked", out)
        self.assertNotIn("every event source failed", err)

    def test_no_configured_sources_fails_the_run(self):
        code, out, err = self.run_main([])
        self.assertEqual(code, 1)
        self.assertIn("no event sources are configured", err)


class FakeResponse:
    def __init__(self, status=200, body=b""):
        self.status = status
        self._body = body

    def read(self, n=-1):
        return self._body

    def getcode(self):
        return self.status

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass


class AppsTickErrorTests(unittest.TestCase):
    def setUp(self):
        self.base = "https://example.supabase.test/rest/v1"
        self.key = "service-key"
        for name, value in (("BASE", self.base), ("KEY", self.key)):
            patcher = mock.patch.object(at, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_http_error_raises_tick_error(self):
        err = urllib.error.HTTPError(
            "https://example.supabase.test/rest/v1/market_programs", 503,
            "Service Unavailable", {}, io.BytesIO(b"down"))
        out = io.StringIO()
        with mock.patch("urllib.request.urlopen", side_effect=err):
            with contextlib.redirect_stdout(out):
                with self.assertRaises(at.TickError) as ctx:
                    at.req("GET", "market_programs?select=id")
        self.assertIn("HTTP 503", str(ctx.exception))
        self.assertIn("GET market_programs failed", str(ctx.exception))
        self.assertNotIn(self.key, str(ctx.exception))

    def test_network_error_raises_tick_error(self):
        out = io.StringIO()
        with mock.patch("urllib.request.urlopen",
                        side_effect=urllib.error.URLError("dns down")):
            with contextlib.redirect_stdout(out):
                with self.assertRaises(at.TickError) as ctx:
                    at.req("GET", "market_programs?select=id")
        self.assertIn("network error", str(ctx.exception))

    def test_invalid_json_raises_tick_error(self):
        out = io.StringIO()
        with mock.patch("urllib.request.urlopen", return_value=FakeResponse(200, b"not json")):
            with contextlib.redirect_stdout(out):
                with self.assertRaises(at.TickError) as ctx:
                    at.req("GET", "market_programs?select=id")
        self.assertIn("invalid JSON", str(ctx.exception))

    def test_get_rejects_non_success_status(self):
        with mock.patch.object(at, "req", return_value=(500, None)):
            with self.assertRaises(at.TickError) as ctx:
                at.get("market_programs?select=id")
        self.assertIn("HTTP 500", str(ctx.exception))

    def test_main_fails_when_first_database_read_fails(self):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(at, "req", side_effect=at.TickError("GET market_programs failed with HTTP 503")):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = at.main([])
        self.assertEqual(code, 1)
        self.assertIn("apps_tick failed", err.getvalue())
        self.assertIn("HTTP 503", err.getvalue())

    def test_main_fails_when_the_run_record_cannot_be_written(self):
        def fake_req(method, path, body=None, prefer="return=representation"):
            if method == "GET":
                return 200, []
            if path == "automation_runs":
                return 503, None
            raise AssertionError((method, path))

        out, err = io.StringIO(), io.StringIO()
        no_knock = {"KNOCK_API_KEY": "", "KNOCK_WORKFLOW_KEY": ""}
        with mock.patch.dict(os.environ, no_knock), \
                mock.patch.object(at, "req", side_effect=fake_req), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = at.main([])
        self.assertEqual(code, 1)
        self.assertIn("POST automation_runs failed with HTTP 503", err.getvalue())

    def test_main_succeeds_with_empty_reads_and_a_recorded_run(self):
        def fake_req(method, path, body=None, prefer="return=representation"):
            if method == "GET":
                return 200, []
            if method == "POST" and path == "automation_runs":
                return 201, None
            raise AssertionError((method, path))

        out = io.StringIO()
        no_knock = {"KNOCK_API_KEY": "", "KNOCK_WORKFLOW_KEY": ""}
        with mock.patch.dict(os.environ, no_knock), \
                mock.patch.object(at, "req", side_effect=fake_req), \
                contextlib.redirect_stdout(out):
            code = at.main([])
        self.assertEqual(code, 0)
        self.assertIn('"closed_programs": 0', out.getvalue())

    def test_knock_api_error_fails_the_pass(self):
        row = {
            "id": 7, "user_email": "vendor@example.test", "kind": "booth_fee_due",
            "subject": "Booth fee due", "body": "Pay the organizer", "href": "itinerary.html",
        }

        def knock_down(req, timeout=None):
            raise urllib.error.HTTPError(
                req.full_url, 503, "Service Unavailable", {}, io.BytesIO(b"down"))

        out = io.StringIO()
        with mock.patch.dict(os.environ, {"KNOCK_API_KEY": "k", "KNOCK_WORKFLOW_KEY": "wf"}), \
                mock.patch.object(at, "get", return_value=[row]), \
                mock.patch.object(at, "DRY", False), \
                mock.patch.object(at, "req") as req_call, \
                mock.patch("urllib.request.urlopen", side_effect=knock_down), \
                contextlib.redirect_stdout(out):
            with self.assertRaises(at.TickError) as ctx:
                at.deliver()
        self.assertIn("Knock", str(ctx.exception))
        req_call.assert_not_called()

    def test_knock_partial_failure_marks_sent_rows_and_fails(self):
        rows = [
            {"id": "id-1", "user_email": "a@example.test", "kind": "booth_fee_due",
             "subject": "Booth fee due", "body": "Pay the organizer", "href": "itinerary.html"},
            {"id": "id-2", "user_email": "b@example.test", "kind": "booth_fee_due",
             "subject": "Booth fee due", "body": "Pay the organizer", "href": "itinerary.html"},
        ]
        calls = []

        def knock(req, timeout=None):
            calls.append(req.full_url)
            if len(calls) == 1:
                return FakeResponse(200)
            raise urllib.error.HTTPError(
                req.full_url, 502, "Bad Gateway", {}, io.BytesIO(b"down"))

        out = io.StringIO()
        with mock.patch.dict(os.environ, {"KNOCK_API_KEY": "k", "KNOCK_WORKFLOW_KEY": "wf"}), \
                mock.patch.object(at, "get", return_value=rows), \
                mock.patch.object(at, "DRY", False), \
                mock.patch.object(at, "req", return_value=(204, None)) as req_call, \
                mock.patch("urllib.request.urlopen", side_effect=knock), \
                contextlib.redirect_stdout(out):
            with self.assertRaises(at.TickError) as ctx:
                at.deliver()
        self.assertIn("1 Knock email(s) failed", str(ctx.exception))
        req_call.assert_called_once()
        method, path, body = req_call.call_args.args[:3]
        self.assertEqual(method, "PATCH")
        self.assertEqual(path, "market_outbox?id=in.(id-1)")
        self.assertEqual(body, {"sent_at": at.NOW.isoformat()})


if __name__ == "__main__":
    unittest.main(verbosity=2)
