#!/usr/bin/env python3
"""supabase_migrate.py — apply supabase/migrations/*.sql to the live project, no dashboard pasting.

The migrations are written to be re-runnable (`create table if not exists`, `create or replace`,
`drop policy if exists`), and this tool also keeps a ledger in public.jve_migrations (name + sha256), so
it can say what is applied, what is pending, and whether a file changed after it ran.

Transport: the Supabase Management API's SQL endpoint
  POST https://api.supabase.com/v1/projects/{ref}/database/query
which needs one secret, SUPABASE_ACCESS_TOKEN (an access token, sbp_...). The project ref comes from
SUPABASE_URL (https://<ref>.supabase.co) or SUPABASE_PROJECT_REF.

  python3 scripts/supabase_migrate.py --status     # applied / pending / drifted
  python3 scripts/supabase_migrate.py              # apply every pending file, in name order
  python3 scripts/supabase_migrate.py --dry-run    # print the plan, change nothing but the ledger table
  python3 scripts/supabase_migrate.py --force      # re-apply a file that changed after it was applied

Exit codes: 0 current, 1 failed, 2 nothing configured, 3 a file drifted after it was applied.
Nothing secret is ever printed.
"""
import glob
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIR = os.path.join(ROOT, "supabase", "migrations")
LEDGER = """create table if not exists public.jve_migrations (
  name       text primary key,
  sha256     text not null,
  applied_at timestamptz not null default now()
);"""


def files():
    return sorted(glob.glob(os.path.join(DIR, "*.sql")))


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def lit(s):
    return "'" + str(s).replace("'", "''") + "'"


def rows_of(data):
    """The endpoint answers a select with a list of row objects; tolerate the other wrappers too."""
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for k in ("result", "rows", "data"):
            if isinstance(data.get(k), list):
                return data[k]
    return []


class Api:
    def __init__(self):
        token = os.environ.get("SUPABASE_ACCESS_TOKEN", "").strip()
        if not token:
            print("nothing configured: add SUPABASE_ACCESS_TOKEN (Supabase -> Account -> Access tokens)")
            print("as a project secret. Nothing was changed.")
            sys.exit(2)
        ref = os.environ.get("SUPABASE_PROJECT_REF", "").strip()
        if not ref:
            host = urllib.parse.urlparse(os.environ.get("SUPABASE_URL", "")).hostname or ""
            m = re.match(r"^([a-z0-9]{16,})\.supabase\.(co|in)$", host)
            ref = m.group(1) if m else ""
        if not ref:
            print("missing SUPABASE_URL (https://<ref>.supabase.co) or SUPABASE_PROJECT_REF; nothing changed")
            sys.exit(2)
        self.url = "https://api.supabase.com/v1/projects/" + ref + "/database/query"
        self.token = token

    def run(self, sql):
        body = json.dumps({"query": sql}).encode("utf-8")
        req = urllib.request.Request(self.url, data=body, method="POST", headers={
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json",
            "Accept": "application/json",
        })
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                raw = r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:600]
            print("  ! SQL failed (" + str(e.code) + "): " + detail)
            sys.exit(1)
        except urllib.error.URLError as e:
            print("  ! network: " + str(e.reason))
            sys.exit(1)
        if not raw.strip():
            return []
        try:
            return rows_of(json.loads(raw))
        except ValueError:
            return []

    def applied(self):
        out = {}
        for r in self.run("select name, sha256 from public.jve_migrations order by name"):
            if isinstance(r, dict) and r.get("name"):
                out[str(r["name"])] = str(r.get("sha256") or "")
        return out


def write(api, sql):
    body = sql.rstrip()
    if not body.endswith(";"):
        body += ";"
    api.run(body + "\n")


def main():
    status_only = "--status" in sys.argv
    dry = "--dry-run" in sys.argv
    force = "--force" in sys.argv
    fs = files()
    if not fs:
        print("no migrations in " + DIR)
        return 0
    api = Api()
    print(str(len(fs)) + " migration file(s) in supabase/migrations")
    # creating the ledger is idempotent, and it is what makes --status readable on a fresh project
    api.run(LEDGER)
    done = api.applied()
    pending, drifted = [], []
    for f in fs:
        name, h = os.path.basename(f), sha(f)
        if name not in done:
            pending.append((f, name, h))
        elif done[name] != h:
            drifted.append((name, done[name][:12], h[:12]))
    drift_names = {d[0] for d in drifted}
    for name in sorted(done):
        print("  " + ("drifted " if name in drift_names else "applied ") + name)
    for _f, name, _h in pending:
        print("  pending  " + name)
    for name, old, new in drifted:
        print("  ! " + name + " changed after it was applied (" + old + " -> " + new + ")")

    if status_only or dry:
        if not pending and not drifted:
            print("\ncurrent: every migration is applied")
            return 0
        print("\n" + str(len(pending)) + " pending, " + str(len(drifted)) + " drifted; nothing applied")
        return 0 if (not drifted or force) else 3

    failed = 0
    for f, name, h in pending:
        print("applying " + name + " ...", end=" ", flush=True)
        write(api, open(f, encoding="utf-8").read() +
              "\ninsert into public.jve_migrations (name, sha256) values (" + lit(name) + ", " + lit(h) + ")")
        print("ok")
    for name, _old, new in drifted:
        path = os.path.join(DIR, name)
        if not force:
            failed += 1
            print("refusing " + name + ": it changed after it was applied; review it, then re-run with --force")
            continue
        print("re-applying drifted " + name + " ...", end=" ", flush=True)
        write(api, open(path, encoding="utf-8").read() +
              "\nupdate public.jve_migrations set sha256 = " + lit(new) + ", applied_at = now() where name = " + lit(name))
        print("ok")
    if failed:
        return 1
    print("done: every migration is applied")
    return 0


if __name__ == "__main__":
    sys.exit(main())
