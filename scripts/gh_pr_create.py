"""Fail-closed `gh pr create` wrapper: always targets this repo's fork.

Why: in a fork clone, bare `gh pr create` defaults the base repo to the
fork's PARENT (upstream). That is how PR #929 in ai-job-search-dev was
created accidentally by an agent in Dec 2026 (see Paseo hang note).

Usage (from repo root or any subdir):
  python scripts/gh_pr_create.py --check-only
      Print the resolved target repo and exit (0 iff it matches expectation).
  python scripts/gh_pr_create.py <gh pr create args...>
      Runs: gh pr create -R <owner/repo> <args...>

Expected repo resolution, in order:
  1. --repo OWNER/REPO argument (must match origin remote; mismatch aborts)
  2. GH_REPO environment variable (pinned per-repo in mise.toml [env])
  3. origin remote owner/repo (the fork itself)

Refuses (exit 2) if the resolved target's owner is not the origin owner,
or if origin cannot be parsed. Never guesses.
"""
import os, re, subprocess, sys


def origin_repo():
    r = subprocess.run(['git', 'remote', 'get-url', 'origin'], capture_output=True, text=True)
    if r.returncode != 0:
        return None
    url = r.stdout.strip()
    m = re.search(r'github\.com[:/]([^/]+)/([^/]+?)(?:\.git)?$', url)
    return f'{m.group(1)}/{m.group(2)}' if m else None


def main():
    args = sys.argv[1:]
    explicit = None
    if '--repo' in args:
        i = args.index('--repo')
        explicit = args[i + 1]
        args = args[:i] + args[i + 2:]
    elif '-R' in args:
        i = args.index('-R')
        explicit = args[i + 1]
        args = args[:i] + args[i + 2:]

    origin = origin_repo()
    if not origin:
        print('gh_pr_create: cannot parse origin remote; refusing', file=sys.stderr)
        return 2
    env_repo = os.environ.get('GH_REPO') or None
    expected = explicit or env_repo or origin
    if explicit and explicit != origin:
        print(f'gh_pr_create: --repo {explicit} does not match origin {origin}; refusing', file=sys.stderr)
        return 2
    if env_repo and env_repo != origin:
        print(f'gh_pr_create: GH_REPO={env_repo} does not match origin {origin}; refusing', file=sys.stderr)
        return 2
    if expected.split('/')[0] != origin.split('/')[0]:
        print(f'gh_pr_create: target {expected} is not origin owner {origin}; refusing', file=sys.stderr)
        return 2

    if args[:1] == ['--check-only']:
        print(f'gh_pr_create: target repo = {expected} (origin {origin})')
        return 0

    cmd = ['gh', 'pr', 'create', '-R', expected] + args
    print(f"gh_pr_create: running: {' '.join(cmd)}", file=sys.stderr)
    return subprocess.run(cmd).returncode


if __name__ == '__main__':
    sys.exit(main())
