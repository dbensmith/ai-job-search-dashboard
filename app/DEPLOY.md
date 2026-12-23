# Deploying the dashboard

Design: [Secrets Management](docs/design/secrets-management.md) (environment variables or 1Password) and [Dashboard data pipeline](docs/design/data-pipeline.md).

Everything runs in GitHub Actions (`.github/workflows/deploy-dashboard.yml`); you press nothing after setup. **Deploys are off until the repository variable `DASHBOARD_DEPLOY` is `true`.** Without it (a public fork, or a repo with no Cloudflare account yet) the workflow only validates: `tofu fmt`/`validate` and the node tests. It reads no secret. Triggers are narrowed to `app/`, `.mise-version`, `.github/workflows/deploy-dashboard.yml` and `.github/actions/dashboard/`; draft PRs are skipped, and a push to `master` runs only when `DEPLOY_AUTO_APPLY` is `true`.

| When | What runs | Changes anything? |
| --- | --- | --- |
| `DASHBOARD_DEPLOY` not `true`, or no deploy settings at all | tests, `tofu fmt`/`validate`; the job summary says how to turn deploys on | No, and the check stays green |
| Pull request (non-draft: `opened`, `synchronize`, `reopened`, `ready_for_review`; same repo, deploys on) | the same, preflight, **`tofu plan`** posted as a PR comment for every commit that changes `app/`, `.mise-version`, `.github/workflows/deploy-dashboard.yml` or `.github/actions/dashboard/` (drafts are skipped) | No. Creates nothing, not even the state bucket |
| Fork or Dependabot PR | tests, `tofu fmt`/`validate` only (GitHub withholds secrets from them) | No |
| Push to `master` (deploys on) | skipped entirely unless the repository variable `DEPLOY_AUTO_APPLY` is `true`; when it is `true`, the same checks then **apply** | Only with auto-apply on; skipped when off |
| Manual run (Actions, *Dashboard*) | mode `plan` or `apply` (plans, then applies that plan); `env` `prd` (default) or `stg`; `spikes` (stg only) also runs the S1/S2/S4 verification spikes afterwards | Only in `apply` (plus synthetic spike events on stg when `spikes` is on) |

Safeguards: apply refuses any plan that deletes or replaces a resource, the deployed page and `/api/health` are probed afterwards and the run fails unless Access blocks anonymous requests to both, and the hostname and emails are replaced in the PR comment and summary. GitHub Free private repositories have no required-reviewer gate for environments, so the approval step is: read the PR comment, merge, and keep `DEPLOY_AUTO_APPLY` off until you trust it.

## Set up (any starting point)

1. **Token.** Open [this pre-filled link](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access_acct%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%5D&accountId=%2A&zoneId=all&name=ai-job-search-dashboard-deploy). It fills eight of the nine permissions in the table below; add **Account, Access: Service Tokens, Edit** by hand (no link key for it is documented, and Cloudflare silently drops keys it does not recognize). Check all nine are listed, Continue, Create Token, copy it.
2. **Settings (once per deployment).** `cd app && mise install && mise run setup` (flags: `--source env|1password --vault V --hostname H --emails E`; anything missing is asked, secrets hidden). `env` stores the settings as GitHub secrets; `1password` stores them in a vault and sets `OP_VAULT_BOOTSTRAP`. Either way setup also generates the OpenTofu state encryption key, and switching later with another run removes the old source. Details: [Secrets Management](docs/design/secrets-management.md).

   The bootstrap logic is cross-platform Node (`app/deploy/setup.mjs`, zero dependencies), run by `mise run setup` on every OS; `app/scripts/setup.sh` and `app/scripts/setup.ps1` are thin wrappers only. Windows (PowerShell, no bash anywhere in the path): `powershell -ExecutionPolicy Bypass -File app\scripts\setup.ps1 -TargetVault <vault> [-Hostname <host> -Emails <emails>]` trusts the configs, installs the app tools, and runs `node deploy/setup.mjs` (under `op run --env-file app/.env --` only when that file holds `op://` references — copy `app/.env.example` over it and point the references only at target-vault items; never stage the deploy token in a vault agents can read), then finishes with `mise run settings` and `mise run preflight`. Without `app/.env`, setup prompts for anything missing (token hidden) or reads the canonical items already in the target vault.

   Setup adds no sign-in addresses you did not provide. To also allow a guest alias (`job-search-guest@<your zone>` by default when requested), pass `--guest-local NAME` (or `-GuestLocal NAME` to the PowerShell wrapper). Access emails a one-time PIN to allowed addresses, so add a Cloudflare Email Routing route (domain, Email, Email Routing, Routes) forwarding the alias to your inbox; you pass the PIN on.
3. **Turn deploys on.** Set the repository variable `DASHBOARD_DEPLOY` to `true`, then open a PR (or run *Dashboard* manually, mode `plan`). If anything is missing or the token lacks a permission, the run fails with a list naming each item and a link to where to set it; fix and re-run. When it is green, read the plan, then merge (with auto-apply on) or run mode `apply`.

Only if the preflight says so: enable **R2** (Dashboard, R2 Object Storage, free plan) or **Zero Trust** (Dashboard, Zero Trust, Free plan). Both are dashboard-only sign-ups and may ask for a payment method; neither is charged within free limits. Other things that cannot be automated: minting the first token and moving a domain's nameservers to Cloudflare.

## Deploying from a repository that holds the records

The public fork never sees real records. Keep them in a private repository created from this one (SETUP.md) and sync this fork into it: the private repository then carries `app/`, `.github/actions/dashboard` and `.github/workflows/deploy-dashboard.yml` unchanged, and needs no workflow or code of its own. Run every step in this file from the private clone, so `mise run setup` writes its settings (repository variables and secrets) to the private repository and never to a public one.

The Worker serves `app/web` backed by D1/R2 rather than `site/`, so `deploy-dashboard.yml` no longer runs `tools/build_report.py` or passes `data-dir`. `pages.yml` builds the public static demo (`site/`) from `tracker/examples/events.csv` for GitHub Pages. The composite action retains the deprecated `data-dir` input for caller compatibility and still refuses a non-empty `data-dir` in a public repository, so a mistake cannot publish a record in a run log.

## Local development (mise)

CI runs the same `mise` tasks you can run on a dev box, in a container, or in an agent sandbox such as Claude Code, so they cannot drift. Tools are pinned in `app/mise.toml` (Node, OpenTofu; checksums in `mise.lock`; wrangler is pinned by `package-lock.json`). In 1Password mode, `op` comes from the OS package manager locally and `1Password/install-cli-action` in CI.

```
# one time: install mise (https://mise.jdx.dev), then
cd app
mise trust && mise install
mise run check                    # tofu fmt + validate + unit tests: no credentials, no Cloudflare
```

The tasks that talk to Cloudflare read the settings from `app/.env` (or the environment), or from 1Password when `OP_VAULT_BOOTSTRAP` is set; see [Secrets Management](docs/design/secrets-management.md). Values are never printed. The plan and apply tasks build `dist/entry.js` themselves with `npm run bundle` (wrangler dry run), so no site build is needed first; `mise run site` still builds the static report used by the public demo.

| Task | Same as CI step | Needs | Changes anything? |
| --- | --- | --- | --- |
| `mise run check` (`fmt`, `validate`, `test`) | tofu fmt/validate, unit tests | nothing; first `install`/`validate` download packages once | No |
| `mise run bundle` | Build the Worker bundle | nothing | Writes `dist/` |
| `mise run site` | None (public demo built by pages.yml) | Python | Writes `site/` |
| `mise run settings` | | nothing | No: shows the source and which names are set |
| `mise run preflight` / `preflight-stg` (both steps in one process, as CI runs them; `preflight-names`/`preflight-token` and `-stg` variants remain for standalone checks) | Preflight | the three settings; the token step calls Cloudflare | No, read-only |
| `mise run plan` | PR dry run | the three settings, Cloudflare reachable | No: nothing created, not even the state bucket |
| `mise run plan-save` | manual `plan` | same | Creates only the empty state bucket, saves the plan |
| `mise run apply --confirm-apply` | manual `apply` / auto-apply | same | **Yes.** Refuses without the flag. Plan, then apply (one Node process via `app/scripts/apply.mjs`, so 1Password settings resolve once) |
| `mise run plan-stg` / `plan-save-stg` / `apply-stg --confirm-apply` | same, for the `stg` environment | same | Same as their `prd` counterparts, in separate state |
| `mise run migrate` / `migrate-stg` | post-apply D1 migrations step | settings, D1 reachable | Idempotently applies `migrations/*.sql` (sorted) to that environment's D1 database; also runs automatically after every `apply`/`apply-stg` |
| `mise run spikes-stg` | `Run stg spikes (S1/S2/S4)` (manual `env=stg`, `spikes=true` only) | stg already applied | **Yes, stg only.** Verifies authenticated `/api/health`, then runs S2, S1 and S4; writes synthetic events to stg. Refused on `prd` |

Agent sandbox note: `mise run check` works with no secrets and no Cloudflare access, so an agent can verify any change. Everything else needs the token and outbound HTTPS to `api.cloudflare.com` (and the R2 endpoint for state). Do not hand an agent the token if it should not be able to apply, because the token itself can change Cloudflare; the `--confirm-apply` flag is a guard against accidents, not a permission boundary. In 1Password mode, give the sandbox `OP_VAULT_BOOTSTRAP` and its own read-only service account token as `OP_SERVICE_ACCOUNT_TOKEN`.

Updating tools: Renovate bumps the tool versions in `mise.toml` and their checksums in `mise.lock` (via its mise manager), and the mise binary version in the root `.mise-version` (via a custom manager). The mise-action step in the composite action and `scripts/session-setup.sh` read that one file, so a bump never has to edit a workflow. By hand: change a tool version in `mise.toml` and run `mise lock`, or edit `.mise-version`.

## Environments and records operations

`--env stg` (or `prd`, the default) selects a separate OpenTofu state key (`ai-job-search/stg.tfstate`), plan file (`infra/dashboard-stg.tfplan`), Worker script name (`ai-job-search-dashboard-stg`), and resource names (`job-search-data-stg`, `job-search-files-stg`, `ai-job-search-records-stg`). Both environments can share one account and one Zero Trust team.

The stg hostname is derived from the prd hostname by replacing its first label: `<first-label>-stg.<rest>` — `dashboard.example.com` becomes `dashboard-stg.example.com`, one level deep so the free Universal SSL wildcard `*.example.com` for the zone covers it. Set the optional `CLOUDFLARE_HOSTNAME_STG` to override the derived name (it is validated like `CLOUDFLARE_HOSTNAME` and redacted like it). Local entrypoints are cross-platform Node: `node deploy/setup.mjs` for bootstrap and `node scripts/apply.mjs` (plus `--env stg` where relevant) for plan-and-apply.

Manual runs of the *Dashboard* workflow take an `env` input (`prd`, the default, or `stg`) selecting the separate state key, plan file and resources above, plus a `spikes` boolean (default off). `spikes` is stg only — the workflow and `deploy.mjs` refuse it on `prd` — and requires stg to already be applied (mode `apply` in the same run, or a previous apply; with mode `plan` it re-runs the spikes against the existing stg deployment without changing infrastructure). The optional repository variable `CLOUDFLARE_HOSTNAME_STG` overrides the derived stg hostname in CI exactly as it does locally.

```bash
cd app
mise run plan-stg                       # read-only plan
mise run apply-stg --confirm-apply       # plan, then apply that plan

# Apply the records schema (idempotent; also runs automatically after apply/apply-stg):
mise run migrate-stg                     # or: mise run migrate   (prd)

# Store the records API consumer credentials (service token, hostname, dates) in the app vault OP_VAULT_APP:
mise run records-credentials-stg
```

Every apply now runs the D1 migrations automatically, right after `tofu apply` and before the unauthenticated smoke test: `deploy.mjs` keeps a `schema_migrations` ledger in the database (created if it is missing, one row per applied file) and applies each not-yet-applied `app/migrations/*.sql` in lexicographic order with `wrangler d1 execute job-search-data-<env> --remote --yes --file migrations/<file>`, recording the file only after it succeeds. `0001_initial.sql` is re-run on every deploy on purpose: it is all `CREATE TABLE IF NOT EXISTS`/`INSERT OR IGNORE`, and re-running it is what bootstraps databases created before the ledger existed. New migration files may assume they run once, so keep `0001_initial.sql` frozen and put every change in a new file. Run `mise run migrate` / `migrate-stg` to apply them on their own. The smoke test retries only transient TLS/custom-domain propagation failures (network errors, Cloudflare 525/526/530); a response that is actually served — even a 200 — still fails the run immediately.

`records-credentials` (prd) and `records-credentials-stg` read the service token from the encrypted state and write the API Credential item `ai-job-search-records-prd` or `ai-job-search-records-stg` to that environment's 1Password app vault: `OP_VAULT_APP` for prd (default `ai-job-search`) and `OP_VAULT_APP_STG` for stg when set (else `OP_VAULT_APP`; default `ai-job-search-stg`). Each vault is created if missing and must differ from `OP_VAULT_BOOTSTRAP`. The secret never prints. Remember that 1Password Families allows 1,000 service-account reads per day across the account (read once per session, never per tool call). Setup for harnesses, spikes S1-S4, D1 restore drills and the assumption register: [docs/records.md](../docs/records.md).

### Daily D1 backups

In every environment by default (both `prd` and `stg`, unless `enable_backups` is false) OpenTofu also creates the `job-search-backups-<env>` R2 bucket with a 30-day lifecycle on `backups/` objects, and the Workflow `job-search-d1-backup-<env>`. A Worker cron trigger (cron `0 4 * * *`, 04:00 UTC) starts a Workflow instance daily; the Workflow itself carries no schedule because Workflow scheduled triggers require a paid plan. Each run exports the D1 database through the Cloudflare API, stores the SQL dump at `backups/YYYY-MM-DD.sql` with its SHA-256 in the object metadata, and records the result where `GET /api/backup-status` reads it.

The Workflow needs an **export-only** Cloudflare API token per environment, and the two environments never share one. Cloudflare's D1 export API requires **`D1: Edit`** (`D1 Write` in the API) on the account (no other products), because exporting temporarily acquires a write lock; `D1: Read` is rejected. `mise run setup` mints a separate token for each environment when missing — in 1Password mode the API Credential items `ai-job-search-cloudflare-d1-export-token-prd` and `ai-job-search-cloudflare-d1-export-token-stg` in the bootstrap vault, in env mode the GitHub secrets `CLOUDFLARE_D1_EXPORT_TOKEN_PRD` and `CLOUDFLARE_D1_EXPORT_TOKEN_STG`. Minting needs **`Account API Tokens: Edit`** (API: `Account API Tokens Write`) on the deploy token; without it setup stops and names that fix — or create the token in the dashboard, paste its credential into the item, and re-run setup. `app/1password.env` references both items, so `op run` requires both to exist in the bootstrap vault before any `preflight`, `plan` or `apply` task can run: an existing 1Password deployment must re-run `mise run setup --source 1password --keep-service-account`, or create both items manually, before deploying. `deploy.mjs` forwards only the target environment's token to OpenTofu as `TF_VAR_d1_export_token` and never logs it, so each environment's Worker receives only its own env's token. In `env` mode, when an environment's token is unset its bucket, lifecycle, Workflow and cron trigger are still created, but that Worker's daily runs fail loudly until the token is set and that stack is re-applied. Off-site copying of the dumps (TrueNAS Cloud Sync) is documented in [docs/records.md](../docs/records.md).

**Bootstrap in CI (re-run or greenfield).** The manual *Bootstrap dashboard tokens* workflow (`.github/workflows/bootstrap-dashboard.yml`: Actions, *Bootstrap dashboard tokens*, Run workflow) runs `node deploy/setup.mjs` with the chosen `source` input, then `mise run preflight`. It never runs on a push or a pull request, and the workflow token itself has read-only contents permission.

- **Re-run** (existing 1Password-mode deployment): set `bootstrap_only=true` and `keep_service_account=true`. Setup reads the deploy token, hostname and emails from the vault (the `hostname`/`emails` inputs, when set, override the settings item), keeps existing items, mints only a missing per-environment D1 export token, and writes nothing to GitHub settings; preflight then proves the `app/1password.env` references resolve. Minting needs **Account API Tokens: Edit** (`Account API Tokens Write`) on the deploy token, and a failure there names that fix.
- **Greenfield** (first install, instead of locally): set `source`, `hostname` and `emails` (empty hostname/emails keep an existing settings-item or secret value instead), `keep_service_account=true`, and `bootstrap_only=false` so the full setup runs, including writing GitHub settings. Root credentials must be provisioned once beforehand and cannot be scripted: in 1Password mode, the vault, the `OP_SERVICE_ACCOUNT_TOKEN` secret (a service account created in 1Password by an admin, scoped read/write on that vault) and the deploy-token item in the vault; in env mode, the `CLOUDFLARE_API_TOKEN` secret set in GitHub. Either mode also needs the `BOOTSTRAP_GITHUB_TOKEN` secret — a fine-grained PAT with Administration (variables/secrets write) on this repository — whenever the GitHub settings tail runs; without it, the workflow token cannot write variables or secrets. Service-account creation stays a local setup step (an admin-session action in 1Password), so CI keeps the pre-provisioned service account.

The `vault` input (1Password mode only) overrides the `OP_VAULT_BOOTSTRAP` repository variable. Local `mise run setup` remains canonical for first-time bootstrap where a desktop 1Password session is available.

**Archived settings duplicate.** If secret resolution fails with `could not find item ai-job-search-deploy-settings … deleted or archived` while an active item exists, an archived same-title copy is shadowing title resolution: setup keeps an unchanged settings item, reads it by UUID when title resolution fails, and deletes archived copies by UUID on a best-effort basis. The 1Password CLI has no permanent-delete flag (`op item delete --help` lists only `--archive`/`--vault`), so if resolution still fails, purge the archived copy in the 1Password app (Archive, then Recently Deleted → Destroy permanently) and re-run setup.

## Which scenario am I in?

| You have | What happens |
| --- | --- |
| New GitHub repo, new Cloudflare account (domain added) | Creates the state bucket, Zero Trust team (named after the zone, or `CLOUDFLARE_ACCESS_TEAM_NAME`), Access policy and application, Worker and custom domain |
| Zero Trust team already exists | Reused as is, never modified |
| A DNS record already exists for the hostname | Preflight warns. Delete that record (or pick another hostname) before applying, or the custom-domain step fails |
| Token missing a permission, R2 or Zero Trust not enabled | Preflight fails before anything runs and names the permission |
| Keeping all settings in 1Password | See [Secrets Management](docs/design/secrets-management.md). Only `OP_SERVICE_ACCOUNT_TOKEN` is stored in GitHub |
| Not using Actions | Run the same tasks locally with mise, see *Local development* |

Optional repository variables: `CLOUDFLARE_ACCOUNT_ID` (default: the account that owns the zone), `CLOUDFLARE_ACCESS_TEAM_NAME` (only used when the account has no Zero Trust team; must be unused across Cloudflare), `CLOUDFLARE_HOSTNAME_STG` (stg hostname override; default derives `<first-label>-stg.<rest>` from `CLOUDFLARE_HOSTNAME`).

Optional repository secrets (env mode): `CLOUDFLARE_D1_EXPORT_TOKEN_PRD` / `CLOUDFLARE_D1_EXPORT_TOKEN_STG` (see *Daily D1 backups* above).

## State encryption

State and plans are always encrypted client-side (OpenTofu reads `TF_ENCRYPTION`: PBKDF2 passphrase, AES-GCM, enforced), since R2 has no customer-managed keys. Setup generates the key once and keeps it on re-runs and when switching methods. Losing it loses the state; re-import the resources with `tofu import`.

### Token permissions to confirm in step 1

The link pre-fills eight; add Access: Service Tokens by hand. Workflows has no permission of its own: its API accepts Workers Scripts: Edit.

| # | Scope | Permission |
| --- | --- | --- |
| 1 | Account | Workers Scripts: Edit (also covers Workflows) |
| 2 | Account | Workers R2 Storage: Edit |
| 3 | Account | D1: Edit |
| 4 | Account | Access: Apps and Policies: Edit |
| 5 | Account | Access: Service Tokens: Edit |
| 6 | Account | Access: Organizations, Identity Providers, and Groups: Edit |
| 7 | Zone | Workers Routes: Edit |
| 8 | Zone | DNS: Edit |
| 9 | Zone | Zone: Read |

**Account, Account API Tokens: Edit** is optional: it is only needed if you want `mise run setup` to auto-mint the per-environment D1 export tokens.

You may narrow the token to your one account and the one zone on the same screen.

### What the deploy creates for you

| Thing | Created by |
| --- | --- |
| Cloudflare account id, Zero Trust team name | read from the hostname's zone (no setting needed) |
| R2 bucket for OpenTofu state | OpenTofu bootstrap stack (`infra/bootstrap`), applied only when the bucket is missing; its state then moves into that bucket, and state is locked with a lock file (`use_lockfile`) |
| The bucket's S3 credentials | derived from the token |
| D1 records database, R2 files bucket, Access service token | OpenTofu (`infra/main.tf`, provider pinned) |
| R2 backups bucket (`job-search-backups-<env>`), its 30-day lifecycle, the daily D1 backup Workflow (`job-search-d1-backup-<env>`), and the Worker cron trigger (`0 4 * * *`) that starts it | OpenTofu (`infra/main.tf`, every environment by default; `enable_backups` overrides) |
| Zero Trust team (if none), Access policies and application, the Worker with `app/web` assets, its custom domain | OpenTofu (`infra/main.tf`, provider pinned) |
| `site/` (the public demo) | `python tools/build_report.py` (`.github/workflows/pages.yml`, separate from the Worker deploy) |

## Free plan notes

Everything fits the Cloudflare free tier: Workers static assets (free and unlimited requests), Access (up to 50 users), a custom domain on a free zone, R2 (10 GB).

### Bot Fight Mode (Free plan)

Bot Fight Mode is a zone-wide bot setting (dashboard Bot settings; API `bot_management.fight_mode`). This stack does not manage it in OpenTofu, and the deploy workflow does not change it. On the Free plan it applies to the whole zone, every proxied hostname, and cannot be scoped to exempt just the dashboard hostname. WAF skip and custom rules do not bypass it on the Free plan. Check the current Cloudflare documentation for the latest Free-plan details before relying on this.

It acts at the edge, before Cloudflare Access and before the Worker or origin. A `managed_challenge` therefore fails automated, API-style requests outright (HTTP 403 with a `cf-mitigated: challenge` response header). The request never reaches Access, so service-token headers cannot help. A browser can pass the challenge; a script or CI runner making non-browser requests (for example Node fetch) cannot.

This hits non-browser automation in general: CI verification spikes and post-apply probes, records API clients using service tokens, and uptime or synthetic monitors. The symptom is an authenticated request that should pass Access returning 403 with `cf-mitigated: challenge`. An Access failure does not carry that header, and a managed WAF block is a separate control; treat the header as the sign that Bot Fight Mode intervened first.

| Choice | Trade-off |
| --- | --- |
| Keep Bot Fight Mode on | Scanner and automation noise is challenged early at the edge, zone-wide, so less junk reaches Access and origins. Legitimate automation against a custom domain on that zone can be blocked indistinguishably, including this stack's own CI verification. |
| Turn Bot Fight Mode off | Service-token clients (the spikes and records API) can reach Access as designed. The cost is zone-wide, not dashboard-only: every proxied hostname on the zone loses the early bot challenge, so scanner probes reach the next layers and origins more often, with more origin load, log noise, and scraping or enumeration surface. This is a zone-owner decision affecting any other sites sharing the zone. |

Without Bot Fight Mode, the other controls on the zone still operate as configured: Cloudflare Access on the dashboard hostname is still the front door (this stack's Access application and policies are unchanged), along with the managed WAF rulesets, L7 DDoS protection, Browser Integrity Check, security level, and crawler or AI-bot controls where configured. Bot Fight Mode was never the control that decides who may sign in.

Alternatives are to accept manual or browser-only verification while keeping Bot Fight Mode on, to isolate the dashboard on its own zone so the setting is scoped to that zone (extra operational overhead), or to use a paid plan with finer bot controls. For paid plans, check the current Cloudflare documentation for what can and cannot be bypassed; do not assume a bypass exists.

Pre-flight: before running CI spikes or other API automation against a custom domain, confirm the Bot Fight Mode state for the zone. If probes return 403 with `cf-mitigated: challenge`, that setting, not the Worker, Access policy, or token, is the blocker.

## Rollback

Revert the commit and apply; OpenTofu owns the Worker, so a dashboard change is undone by the next apply. The data lives in the tracker CSV files, never in Cloudflare.

## What was and wasn't tested

`deploy.mjs` (preflight, bootstrap, dry run, destroy guard, redaction, the missing-page guard, the dual page/API Access probe, `--env stg`, and the spike helpers) is unit-tested with a fake Cloudflare API, `tofu` and `wrangler`. `infra/main.tf` and `infra/bootstrap/main.tf` pass `tofu fmt` and `tofu validate`, with and without `dist/entry.js`. Not tested, because nothing here has Cloudflare credentials: the workflow against a real account, the PR comment step, the token link, the R2 backend and the bootstrap's state migration, the Zero Trust organization against a live account, the Worker upload, the D1/R2/Access resources against a live account, and the `op` calls. The first PR run is the real check; failures name the step and the setting.
