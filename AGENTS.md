---
framework_version: 1.0.1
---

# Agent Guidelines: AI Job Search

This workspace is structured to manage job search activities, scraper tools, CVs, cover letters, and interview preparation.

## Thin-Pointer Design (Single Source of Truth)

To prevent duplication and configuration drift across different AI agent frameworks (Claude Code, Google Antigravity, Codex, Cursor, Gemini CLI, etc.), this workspace uses a unified thin-pointer design. All agent runtimes should load the canonical specifications and candidate profiles from the files and directories below:

1. **Personal Candidate Profile:**
   - The candidate profile, contact details, education, and target preferences are defined in [CLAUDE.md](CLAUDE.md) and the individual profile methodology files under [.claude/skills/job-application-assistant/](.claude/skills/job-application-assistant/) (specifically `01-*.md` etc.).
2. **Canonical Workflow Specifications:**
   - The step-by-step instructions and triggers for tasks (setup, scrape, rank, apply, upskill, interview) are defined in the [.claude/](.claude/) directory (specifically under `.claude/skills/` and `.claude/commands/`).
   - Do not duplicate these rules or specifications. Treat `.claude/` files as the single source of truth.
3. **Portal Search Skills:**
   - Job-portal search CLIs are installed under `.agents/skills/` in the portable Agent Skills format (with a `SKILL.md` per portal). None ship with this repo: copy them in from [community-portals](https://github.com/ai-job-search-dev/community-portals). Codex and Antigravity discover these automatically; the `/scrape` workflow in [.claude/skills/job-scraper/](.claude/skills/job-scraper/) orchestrates them.

## Opening pull requests

This clone is a fork. Bare `gh pr create` in a fork clone targets the **upstream** parent repo (`ai-job-search-dev/ai-job-search`) by default — that is how upstream PR #929 was opened accidentally on 2026-12-09 (wrong base; whole-fork diff). Never run bare `gh pr create`.

1. `mise.toml` `[env]` pins `GH_REPO=dbensmith/ai-job-search-dashboard` for mise-activated shells. Do not rely on it alone.
2. Pre-flight: `python3 scripts/gh_pr_create.py --check-only` must print `dbensmith/ai-job-search-dashboard`. Create PRs through the wrapper: `python3 scripts/gh_pr_create.py --title "..." --body "..."` (it refuses mismatched targets and always passes `-R`).
3. After creating, verify `gh pr view <number> --json baseRepository` names `dbensmith/ai-job-search-dashboard`. If the base is `ai-job-search-dev/ai-job-search`, close it immediately and recreate with the wrapper.
