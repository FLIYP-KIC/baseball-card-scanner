-- Migration 0003 — PSA-style condition grade estimate
-- estimated_grade: the vision pass's best-effort 1-10 grade estimate,
--   mirroring PSA's grading scale (centering, corners, edges, surface) from
--   what's visible in the photos. A rough triage signal only — no
--   photo-based estimate replaces an actual professional grading
--   submission; treat it as "worth a closer look", never as a real grade.
-- condition_proxy is now DERIVED from estimated_grade in application code
--   (see deriveConditionProxy in src/tasks/identify-card.ts) instead of
--   being asked of the model directly, so the two values can never disagree.
--
-- The ADD CONSTRAINT statement has no clean IF NOT EXISTS form in plain
-- Postgres — migrate.ts's isAlreadyExistsError safety net treats its
-- "already exists" failure as a no-op on retry, so this file stays safely
-- retriable even if interrupted between the two statements and the
-- schema_migrations tracking insert.

alter table cards add column if not exists estimated_grade integer;
alter table cards add constraint estimated_grade_range check (estimated_grade is null or estimated_grade between 1 and 10);
