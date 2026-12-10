#!/usr/bin/env bash
rm -rf .session site app/infra/.terraform app/infra/bootstrap/.terraform app/dist /tmp/dashboard-report.md
find . -name __pycache__ -type d -not -path './app/node_modules/*' -prune -exec rm -rf {} + 2>/dev/null || true
echo "session:teardown done"
