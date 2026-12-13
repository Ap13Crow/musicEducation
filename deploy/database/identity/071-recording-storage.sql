-- Teachers' own recordings, slice 1 (docs/plans/teacher-recordings.md):
-- private uploads and the storage space they take.
--   UserStorageBonus - extra space an admin gives one person (bytes, with
--                      a note), on top of the free space for their role
--                      (AdminSetting recordings.storage.teacherFreeGb, 5).
-- Usage itself is not stored: it is the size of the files in a person's
-- private and pending uploads (LibraryItem source UPLOAD, visibility not
-- PUBLIC), each file counted once (lib/recordingStorage.ts).
BEGIN;

CREATE TABLE IF NOT EXISTS "UserStorageBonus" (
  "userId"    TEXT         NOT NULL,
  "bytes"     BIGINT       NOT NULL,
  "note"      TEXT,
  "setById"   TEXT         NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserStorageBonus_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "UserStorageBonus_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
DO $$
BEGIN
  ALTER TABLE "UserStorageBonus" ADD CONSTRAINT "UserStorageBonus_bytes_check" CHECK ("bytes" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- The quota sums a person's private uploads.
CREATE INDEX IF NOT EXISTS "LibraryItem_uploadedById_visibility_idx" ON "LibraryItem"("uploadedById", "visibility");

COMMIT;
