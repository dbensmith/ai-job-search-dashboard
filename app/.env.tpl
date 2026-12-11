# Local deploy settings as 1Password references. Copy to app/.env (gitignored),
# replace the placeholders, and run setup under `op run --env-file app/.env`:
#   op run --env-file app/.env -- mise run setup --source 1password --vault <bootstrap-vault>
# app/scripts/setup.ps1 does the copy for you when given -SourceVault/-SourceItem.
# References only: resolved values never touch disk. After a successful setup,
# setup.sh removes the CLOUDFLARE_* lines and records OP_VAULT_BOOTSTRAP, so the
# canonical items in app/1password.env take over.
CLOUDFLARE_API_TOKEN=op://<source-vault>/<source-item>/credential
CLOUDFLARE_HOSTNAME=op://<source-vault>/<source-item>/hostname
CLOUDFLARE_ACCESS_ALLOWED_EMAILS=op://<source-vault>/<source-item>/allowed_emails
OP_VAULT_BOOTSTRAP=<bootstrap-vault>
