-- Migration 0002 — identify-card v3 fields
-- player_printed: the name exactly as printed on the card front (drift
--   detection between on-card spelling and checklist spelling)
-- estimated_value: rough RAW (ungraded) value in USD from the vision pass —
--   a triage signal only, never an appraisal; Phase 2 SportsCardsPro is the
--   pricing source of record

alter table cards add column player_printed text;
alter table cards add column estimated_value numeric;
