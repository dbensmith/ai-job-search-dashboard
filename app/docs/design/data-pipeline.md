# Dashboard data pipeline

Status: implemented. The dashboard Worker serves `app/web` backed by D1/R2 (the records API); `app/web` + D1/R2 replaced the static `site/` Worker upload.

```mermaid
flowchart LR
  CSV["job_search_tracker.csv<br/>+ events CSV"] --> BUILD["python tools/build_report.py"]
  BUILD --> SITE["site/ (index.html)"]
  SITE -- "demo, sample data" --> PAGES["GitHub Pages"]
  WEB["app/web assets"] -- "OpenTofu uploads as Worker assets" --> WORKER["Cloudflare Worker"]
  D1["D1 / R2<br/>(records API)"] --> WORKER
  ACCESS["Cloudflare Access<br/>(allowed emails)"] --> WORKER
```

## Layers and owners

| Layer | Owner | Changes by |
|---|---|---|
| The records (applications, events) | the tracker CSV files, written by the tracker tools and Claude skills | commits to the data repo |
| The Worker page and records API | `app/web` assets plus D1/R2 (records API), deployed by OpenTofu | plan and apply (`app/DEPLOY.md`) |
| The static report / public demo | upstream's `tools/html_report.py`, run by `tools/build_report.py` (derives the CSV from the events log; the page is upstream's, unchanged); same input and same day give the same `site/` | `python tools/build_report.py [--root DIR] [--events FILE] [--out site]` |
| Hosting | OpenTofu (`app/infra/main.tf`): Worker with `app/web` assets, D1/R2, custom domain, Access application and allowed-emails policy | plan and apply (`app/DEPLOY.md`) |

`tools/build_report.py` -> `site/` now serves the public GitHub Pages demo (`pages.yml`, built from `tracker/examples/events.csv`) and local static report builds (`mise run site`). It no longer feeds the Worker upload.

Events carry two times: `date` is when the event happened (occurred) and `recorded_at` is when the row was written (recorded, stamped by the tracker tools and by the Worker). Roles replay in occurred order, so a late-logged event still lands in its place in the timeline; append order is the recorded order.

## Where it runs

- **Real-data deployment:** the fork owns all of the logic and a private repository that holds the records carries the workflow and action unchanged through fork syncs. `.github/actions/dashboard` is a composite action (checks, Cloudflare preflight, plan, apply), run by `deploy-dashboard.yml`. Neither `deploy-dashboard.yml` nor `.github/actions/dashboard` builds `site/` or triggers on `tracker/**` / `tools/build_report.py`; they trigger only on `app/**`, `.mise-version`, `.github/workflows/deploy-dashboard.yml`, and `.github/actions/dashboard/**` (skipping draft PRs, and skipping `push` to `master` unless `DEPLOY_AUTO_APPLY == 'true'`). The private repo adds settings, not code. The settings (Cloudflare token or 1Password service account) stay in the private repo too. `action.yml` retains the deprecated `data-dir` input (refusing non-private repos) for caller compatibility. Why not run it here with a token to the private repo: a public repository's run logs are public, and one stray line from a build (or a validation error that quotes a row) would publish a record. Cloudflare Access is the only front door.
- **Public fork:** `deploy-dashboard.yml` (no `DASHBOARD_DEPLOY`) only validates (tofu fmt/validate, node tests). `pages.yml` publishes a demo built from `tracker/examples/events.csv` to GitHub Pages. Sample data only.
