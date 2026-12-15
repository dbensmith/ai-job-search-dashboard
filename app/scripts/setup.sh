#!/usr/bin/env bash
# Thin wrapper: all bootstrap logic lives in deploy/setup.mjs (cross-platform).
set -euo pipefail
cd "$(dirname "$0")/.."
exec node deploy/setup.mjs "$@"
