from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
HTML_FILES = [ROOT / "index.html", ROOT / "auth.html", ROOT / "quote.html"]

for html_file in HTML_FILES:
    source = html_file.read_text(encoding="utf-8")
    scripts = re.findall(r"<script(?:\s[^>]*)?>(.*?)</script>", source, flags=re.DOTALL | re.IGNORECASE)
    if not scripts:
        raise SystemExit(f"No inline JavaScript found in {html_file.name}")
    for index, script in enumerate(scripts, start=1):
        with tempfile.NamedTemporaryFile("w", suffix=".js", encoding="utf-8") as temp:
            temp.write(script)
            temp.flush()
            result = subprocess.run(["node", "--check", temp.name], capture_output=True, text=True)
        if result.returncode:
            print(result.stdout)
            print(result.stderr)
            raise SystemExit(f"JavaScript syntax error in {html_file.name}, script #{index}")
    print(f"{html_file.name}: {len(scripts)} inline script(s) passed syntax check")
