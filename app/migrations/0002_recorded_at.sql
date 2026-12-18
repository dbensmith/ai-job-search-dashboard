-- Schema 2: two times per event. `date` is when it happened (occurred);
-- `recorded_at` is when the row was written (recorded, ISO 8601 UTC).
-- Rows written before this migration keep an empty recorded_at and are read as
-- recorded at their date (legacy). No existing row is rewritten.
--
-- This file runs once per database: deploy.mjs migrateD1 keeps the
-- schema_migrations ledger, so it is never re-applied (SQLite has no
-- ADD COLUMN IF NOT EXISTS). 0001_initial.sql stays frozen and keeps running
-- every deploy, because it is all IF NOT EXISTS.
ALTER TABLE events ADD COLUMN recorded_at TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_events_recorded_seq ON events(recorded_at, seq);
UPDATE meta SET value = '2' WHERE key = 'schema_version';
