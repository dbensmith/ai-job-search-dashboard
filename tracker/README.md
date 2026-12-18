# Tracker events log

`tracker/events.csv` is the source of truth for your job search: one row per action, appended and never rewritten. Roles, their status and history are derived from it. `job_search_tracker.csv` (the file upstream's commands read) is regenerated from it after every write, so `/rank`, `/outcome` and `/html-report` keep working. Rows are never rewritten; git history is the backstop.

The file holds your own data, so it is gitignored here. A fictional sample lives in `examples/events.csv`; the demo dashboard is built from it.

```
date,id,type,company,role,field,value,note,artifact,commit,recorded_at
```

Each row carries two times:

- **`date` (occurred)** - when the event actually happened, a calendar date.
- **`recorded_at` (recorded)** - when the row was written, an ISO 8601 UTC timestamp such as `2026-12-18T09:30:00Z`. The tools stamp it on every append; never type it.

Append order is monotonic by `recorded_at` (the append-only guarantee), while roles are replayed in occurred order (same date keeps append order). So you can append a row today for something that happened earlier - a recruiter reply that arrived yesterday but is recorded today - with its true occurred date, without rewriting history. A legacy log without the `recorded_at` column still reads; those rows count as recorded at their `date` and are never rewritten.

| Type | Meaning |
|---|---|
| `found` | creates the role (`company` and `role` required, once per `id`) |
| `set` | `field`=`value`, one of the editable fields in `schema.json` (latest wins; empty value clears) |
| `validated` | the posting was checked on the employer's own career page |
| `decided_to_apply`, `drafted`, `applied` | the path to a submission |
| `outreach_sent`, `response_received`, `screen_scheduled`, `follow_up_sent`, `role_closed` | dated steps that do not change the status (`role_closed` stamps `closed_on`) |
| `interview` | `value` = stage (`recruiter_screen`, `hiring_manager`, `technical`, `panel`, `final`) |
| `offer`, `hired`, `rejected`, `no_response`, `offer_declined`, `withdrawn` | outcomes |
| `skipped` | `value` = reason (`location`, `onsite`, `work_auth`, `on_call`, `level`, `comp`, `closed`, ...) |

`artifact` is the repo path of the evidence (submitted PDF, posting snapshot, submission record) and `commit` the commit that holds it, so the dashboard links straight to it. `tools/tracker_submit.py` fills `commit` from HEAD.

Rules enforced in code (`python3 tools/tracker.py validate`, run by the unit tests): the status path in `schema.json`, recorded order never goes backwards, occurred dates may be back-dated but never lie in the future, `skipped` needs a reason, and a role cannot leave `found` without a `validated` event and the employer's posting URL (a referral needs only `validated`). An event that a back-dated row would replay before its role's `found` event is rejected with both dates.

## Commands

```bash
python3 tools/tracker.py add --company "Acme" --role "Security Architect" --url https://... --fit 75
python3 tools/tracker.py event <id> validated
python3 tools/tracker.py event <id> interview --value recruiter_screen --note "30 min"
python3 tools/tracker.py set <id> comp_min=180000 comp_max=210000 comp_currency=CAD
python3 tools/tracker.py list --open
python3 tools/tracker.py history <id> [--by recorded]   # both times per event; default occurred
python3 tools/tracker_submit.py submit <id> --artifact documents/applications/<pack>/cv.pdf
python3 tools/tracker_submit.py check-packs documents/applications
python3 tools/build_report.py --out site       # the dashboard: site/index.html
```

**Recording a submission is one scripted step.** Never mark an application `applied` by editing a CSV: run `tools/tracker_submit.py submit` first and update the pack row only after it prints `recorded:`. `check-packs` fails while any pack CSV says submitted without an `applied` event.

## Dashboard

`tools/build_report.py` runs upstream's `tools/html_report.py` (no LLM, no network) on the root `job_search_tracker.csv`, which it derives from the log, and writes upstream's page unchanged to `site/index.html`, self-contained; like upstream's, the page shows today's date, so the same input gives the same bytes only within a day. Serve the folder anywhere. This repo publishes a demo from the sample data to GitHub Pages; `app/` deploys it to Cloudflare behind Access.
