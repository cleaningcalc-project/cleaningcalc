"""Read only SQLite schema metadata. Never log DDL, row data or API responses."""
import json
import os
from pathlib import Path
import sqlite3
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
SQL = """SELECT type, name, sql FROM sqlite_master
WHERE type IN ('table','index','trigger','view') AND sql IS NOT NULL
AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'
AND name NOT IN ('d1_migrations','_schema_migrations')"""
ACCOUNT = "81ba1de7120a8a8d7fd3fd1f31d42110"
DATABASE = "4f718cae-4b5a-45c1-ac98-9aeda9eb6c6b"


def schema(rows):
    return {(r["type"], r["name"]): r["sql"].strip() for r in rows}


def signatures():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    try:
        yield 0, {}
        for version, path in enumerate(sorted((ROOT / "migrations").glob("*.sql")), 1):
            if not path.name.startswith(f"{version:04d}_"):
                raise ValueError("Non-contiguous migrations")
            db.executescript(path.read_text())
            yield version, schema(db.execute(SQL))
    finally:
        db.close()


def classify(actual):
    versions = list(signatures())
    matches = [v for v, expected in versions if actual == expected]
    if not matches:
        return "unrecognized"
    if not actual:
        return "empty application schema"
    if matches[-1] == versions[-1][0]:
        return "current DDL"
    return f"earlier DDL matching step {matches[-1]}"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def review():
    config = json.loads((ROOT / "wrangler.jsonc").read_text())
    target = config["env"]["production"]["d1_databases"][0]
    if target["database_id"] != DATABASE or target["database_name"] != "cleaningcalc-main-db-2026":
        raise ValueError("Target mismatch")
    if any(item["database_id"] == DATABASE for item in config["env"]["preview"]["d1_databases"]):
        raise ValueError("Preview mismatch")
    endpoint = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/d1/database/{DATABASE}"
    opener = urllib.request.build_opener(NoRedirect())
    def call(suffix="", data=None):
        request = urllib.request.Request(endpoint + suffix, data=data, headers={
            "Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"],
            "Content-Type": "application/json",
        })
        with opener.open(request, timeout=30) as response:
            payload = json.load(response)
        if not payload.get("success"):
            raise ValueError("Request rejected")
        return payload["result"]
    meta = call()
    if meta["uuid"] != DATABASE or meta["name"] != target["database_name"]:
        raise ValueError("Remote mismatch")
    result, = call("/query", json.dumps({"sql": SQL}).encode())
    if not result.get("success") or result.get("meta", {}).get("rows_written", 0):
        raise ValueError("Unexpected query result")
    return classify(schema(result["results"]))


if __name__ == "__main__":
    try:
        print("DDL review:", review())
    except urllib.error.HTTPError as error:
        raise SystemExit(f"Metadata request failed: HTTP {error.code}") from None
    except Exception:
        raise SystemExit("Unable to verify database metadata") from None
