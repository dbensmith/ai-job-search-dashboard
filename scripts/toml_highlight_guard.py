"""Guard against the Paseo TOML highlighter hang.

Trigger: a TOML multi-line string opener (''' or \"\"\") as the last token on
its line in a CRLF file loops @codemirror/legacy-modes' TOML tokenizer
forever (the fallback regex /^.[^\\"']*/ cannot match \\r), wedging the
Paseo daemon worker on any diff highlight of that file.

Fix: join the opener line with the following line (removes only the inert
leading newline of the string value). Idempotent: a joined opener no longer
matches the toxic pattern, so a second run is a no-op.

Usage:
  python toml_highlight_guard.py check <path> [<path>...]
      Exit 1 and list hits if any toxic opener is found. Paths may be files
      or directories (directories are walked for *.toml, skipping .git,
      node_modules, .venv).
  python toml_highlight_guard.py fix <path> [<path>...]
      Rewrite files in place; print per-file join counts. Exit 0.

Detection is deliberately conservative: any assignment opener at
end-of-line (LF or CRLF) counts as toxic, even though LF-only files do not
currently hang. Closers (delimiter alone on a line) are not openers and are
left alone.
"""
import os, re, sys

OPENER = re.compile(r"=\s*('''|\"\"\")\s*\r?$")
SKIP_DIRS = {'.git', 'node_modules', '.venv', '__pycache__'}


def find_toml_files(paths):
    out = []
    for p in paths:
        if os.path.isdir(p):
            for dirpath, dirnames, filenames in os.walk(p):
                dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
                for fn in filenames:
                    if fn.endswith('.toml'):
                        out.append(os.path.join(dirpath, fn))
        elif os.path.isfile(p):
            out.append(p)
        else:
            print(f'WARN missing: {p}', file=sys.stderr)
    return sorted(set(out))


def analyze(text):
    """Return (hits, fixed_text). hits = list of (lineno, opener_line)."""
    lines = text.split('\n')
    out = []
    hits = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if OPENER.search(line) and i + 1 < len(lines) and lines[i + 1].strip() != '':
            hits.append((i + 1, line.rstrip('\r')))
            # Join: strip trailing \r and newline glue from opener line,
            # append next line verbatim (keeping its own line ending via
            # the split/join on \n; a trailing \r on the next line stays).
            out.append(line.rstrip('\r') + lines[i + 1])
            i += 2
        else:
            out.append(line)
            i += 1
    return hits, '\n'.join(out)


def main():
    if len(sys.argv) < 3 or sys.argv[1] not in ('check', 'fix'):
        print(__doc__)
        return 2
    mode = sys.argv[1]
    files = find_toml_files(sys.argv[2:])
    toxic = 0
    for f in files:
        raw = open(f, 'rb').read()
        text = raw.decode('utf-8')
        hits, fixed = analyze(text)
        if hits:
            toxic += len(hits)
            print(f'{f}: {len(hits)} toxic opener(s) at line(s) {[h[0] for h in hits]}')
            if mode == 'fix':
                open(f, 'wb').write(fixed.encode('utf-8'))
                print(f'  fixed ({len(raw)} -> {len(fixed.encode("utf-8"))} bytes)')
    if mode == 'check':
        print(f'TOXIC: {toxic} opener(s) in {len(files)} file(s) scanned' if toxic
              else f'clean: {len(files)} file(s) scanned, no toxic openers')
        return 1 if toxic else 0
    print(f'done: {toxic} opener(s) joined across {len(files)} file(s)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
