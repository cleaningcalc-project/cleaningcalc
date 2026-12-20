import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG = json.loads((ROOT / "wrangler.jsonc").read_text(encoding="utf-8"))

EXPECTED_ACCOUNT = "81ba1de7120a8a8d7fd3fd1f31d42110"
PREVIEW_ID = "96778c5f-91bb-42ef-ba82-c03cb024cf5a"
PRODUCTION_ID = "4f718cae-4b5a-45c1-ac98-9aeda9eb6c6b"
PRODUCTION_NAME = "cleaningcalc-main-db-2026"
PREVIEW_NAME = "cleaningcalc-v2-preview"

def database(binding, label):
    entries = binding.get("d1_databases", [])
    matches = [item for item in entries if item.get("binding") == "DB"]
    if len(matches) != 1:
        raise SystemExit(f"{label}: expected exactly one DB binding, found {len(matches)}")
    return matches[0]

top_level = database(CONFIG, "top-level")
preview = database(CONFIG.get("env", {}).get("preview", {}), "env.preview")
production = database(CONFIG.get("env", {}).get("production", {}), "env.production")

expected = [
    (top_level, PRODUCTION_ID, PRODUCTION_NAME, "top-level"),
    (preview, PREVIEW_ID, PREVIEW_NAME, "env.preview"),
    (production, PRODUCTION_ID, PRODUCTION_NAME, "env.production"),
]
for actual, database_id, name, label in expected:
    if actual.get("database_id") != database_id or actual.get("database_name") != name:
        raise SystemExit(
            f"Unsafe {label} D1 binding: expected {name} ({database_id}), "
            f"got {actual.get('database_name')} ({actual.get('database_id')})"
        )

if preview["database_id"] == production["database_id"]:
    raise SystemExit("Safety failure: Preview and Production D1 databases must be different")

if CONFIG.get("pages_build_output_dir") != ".":
    raise SystemExit("Unexpected Pages build output directory; review before deployment")

print("Cloudflare Pages/D1 configuration safety check passed: Preview and Production are isolated.")
