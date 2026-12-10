#!/usr/bin/env bash
set -euo pipefail
mods=$(ls tests/test_pii_guard.py tests/test_tracker*.py tests/test_build_report*.py tests/test_html_report*.py tests/test_records*.py 2>/dev/null | sed 's#/#.#; s#\.py$##' || true)
[ -n "$mods" ] || { echo "no dashboard unit tests found" >&2; exit 1; }
vbin() { if [ -d "$1/Scripts" ]; then echo "$1/Scripts"; else echo "$1/bin"; fi; }
py="$(vbin .session/py)/python"
if [ -x "$py.exe" ]; then py="$py.exe"; fi
"$py" -m unittest -q $mods
