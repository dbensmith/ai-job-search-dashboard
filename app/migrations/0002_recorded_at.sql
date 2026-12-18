-- Schema: two times per event. `date` is when it happened (occurred);
-- `recorded_at` is when the row was written (recorded, ISO 8601 UTC).
-- Rows written before this migration keep an empty recorded_at and are read as
-- recorded at their date (legacy). No existing row is rewritten.
--
-- Why a rebuild instead of ALTER TABLE ADD COLUMN: SQLite has no
-- ADD COLUMN IF NOT EXISTS, and every migration file is re-applied on every
-- deploy (deploy.mjs --migrate), so a bare ALTER would fail the second time.
-- The NATURAL LEFT JOIN is the trick that makes the copy read from itself:
-- when the recorded_at column already exists, it is the join column and its
-- value is kept; when it does not, the join contributes a single empty
-- recorded_at. seq and the AUTOINCREMENT sequence are preserved.
CREATE TABLE IF NOT EXISTS _events_recorded_at (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  company TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  field TEXT NOT NULL DEFAULT '',
  value TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  artifact TEXT NOT NULL DEFAULT '',
  "commit" TEXT NOT NULL DEFAULT '',
  writer TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT ''
);

DELETE FROM _events_recorded_at;

INSERT OR REPLACE INTO _events_recorded_at (
  seq, date, id, type, company, role, field, value, note, artifact, "commit", writer, created_at, recorded_at
)
SELECT
  seq, date, id, type, company, role, field, value, note, artifact, "commit", writer, created_at,
  COALESCE(recorded_at, '')
FROM events
NATURAL LEFT JOIN (SELECT '' AS recorded_at WHERE 0);

DROP TABLE events;
ALTER TABLE _events_recorded_at RENAME TO events;

CREATE INDEX IF NOT EXISTS idx_events_date_seq ON events(date, seq);
CREATE INDEX IF NOT EXISTS idx_events_id_date_seq ON events(id, date, seq);
CREATE INDEX IF NOT EXISTS idx_events_recorded_seq ON events(recorded_at, seq);
