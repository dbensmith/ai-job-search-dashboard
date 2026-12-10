#!/usr/bin/env bash
if [ "${usage_confirm_apply:-}" != "true" ]; then
  echo "Refusing to change Cloudflare without --confirm-apply. Read-only first: mise run plan" >&2
  exit 2
fi
node deploy/with-settings.mjs node deploy/deploy.mjs
node deploy/with-settings.mjs node deploy/deploy.mjs --apply
