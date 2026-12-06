-- Private Library items: a customer's digitised records (and later any
-- owner-only upload) live in the Library but are seen only by their owner
-- (uploadedById) and admins - apps/api/src/lib/libraryVisibility.ts.
-- RELEASE_PENDING = the owner asked to make it public; an admin decides.

DO $$
BEGIN
  CREATE TYPE "LibraryVisibility" AS ENUM ('PUBLIC', 'PRIVATE', 'RELEASE_PENDING');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

BEGIN;

ALTER TABLE "LibraryItem" ADD COLUMN IF NOT EXISTS "visibility" "LibraryVisibility" NOT NULL DEFAULT 'PUBLIC';
CREATE INDEX IF NOT EXISTS "LibraryItem_visibility_idx" ON "LibraryItem"("visibility");

COMMIT;
