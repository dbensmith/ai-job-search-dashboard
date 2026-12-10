#!/usr/bin/env bash
set -euo pipefail
vbin() { if [ -d "$1/Scripts" ]; then echo "$1/Scripts"; else echo "$1/bin"; fi; }
py="$(vbin .session/py)/python"
if [ -x "$py.exe" ]; then py="$py.exe"; fi
"$py" tools/pii_guard.py --all
mise run test:dashboard
cd app && mise run check
