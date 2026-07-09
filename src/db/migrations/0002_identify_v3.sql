-- Migration 0002 — identify-card v3 fields
-- player_printed: the name exactly as printed on the card front (drift
--   detection between on-card spelling and checklist spelling)
-- estimated_value: rough RAW (ungraded) value in USD from the vision pass —
--   a triage signal only, never an appraisal; Phase 2 SportsCardsPro is the
--   pricing source of record
--
-- IF NOT EXISTS on both statements: this migration already ran once against
-- the live database before this safety net existed, and additive DDL like
-- this is cheap to make idempotent — a mid-file failure stays safely retriable.

alter table cards add column if not exists player_printed text;
alter table cards add column if not exists estimated_value numeric;
