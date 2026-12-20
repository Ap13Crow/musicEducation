-- Teacher applications: the applicant's first and last name as separate
-- fields (user decision 2026-12-20: no single "Full name" field, people
-- otherwise guess the order). The public profile keeps its own display
-- name. Null for applications submitted before this change.
BEGIN;

ALTER TABLE "TeacherApplication" ADD COLUMN IF NOT EXISTS "firstName" TEXT;
ALTER TABLE "TeacherApplication" ADD COLUMN IF NOT EXISTS "lastName" TEXT;

COMMIT;
