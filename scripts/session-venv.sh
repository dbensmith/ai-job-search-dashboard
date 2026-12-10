#!/usr/bin/env bash
set -euo pipefail
stamp=".session/py.stamp"
want="$(cat .python-version)|$(cat requirements-ci.txt requirements-uv.txt | sha256sum | cut -d' ' -f1)"
# Windows venvs put executables in Scripts/, POSIX venvs in bin/.
vbin() { if [ -d "$1/Scripts" ]; then echo "$1/Scripts"; else echo "$1/bin"; fi; }
if [ ! -x "$(vbin .session/py)/python" ] && [ ! -x "$(vbin .session/py)/python.exe" ] || [ "$(cat "$stamp" 2>/dev/null)" != "$want" ]; then
  mkdir -p .session
  [ -d .session/uv ] || python3 -m venv .session/uv
  ub="$(vbin .session/uv)"
  "$ub/pip" install --quiet --disable-pip-version-check --require-hashes -r requirements-uv.txt
  export UV_PYTHON_INSTALL_DIR="$PWD/.session/python"
  "$ub/uv" python install --quiet "$(cat .python-version)"
  "$ub/uv" venv --quiet --allow-existing --python "$(cat .python-version)" .session/py
  "$ub/uv" pip install --quiet --python .session/py --require-hashes -r requirements-ci.txt
  echo "$want" > "$stamp"
fi
cd app && mise install --quiet && mise run install
