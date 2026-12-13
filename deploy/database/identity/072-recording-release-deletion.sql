-- Teachers' own recordings, slice 2 (docs/plans/teacher-recordings.md):
-- publishing with the copyright check and admin approval (also digitisation
-- slice 6), and deleting your own recordings with 30 days to change your mind.
--   LibraryReleaseRequest - one request to publish a private recording: the
--                           owner's statement (own recording / historic
--                           recording with year and composers), the rights
--                           grant they accepted, and the admin's decision.
--   LibraryItem.deletionRequestedAt / deleteAfter - the owner deleted it;
--                           until deleteAfter they can restore it. Then a
--                           private recording is deleted for good, a
--                           published one stays in the Library and leaves
--                           the owner's account (ownerRemovedAt).
--   MailOutboxKind LIBRARY - release decisions and deletion notices.
ALTER TYPE "MailOutboxKind" ADD VALUE IF NOT EXISTS 'LIBRARY';

BEGIN;

ALTER TABLE "LibraryItem" ADD COLUMN IF NOT EXISTS "deletionRequestedAt" TIMESTAMP(3);
ALTER TABLE "LibraryItem" ADD COLUMN IF NOT EXISTS "deleteAfter" TIMESTAMP(3);
ALTER TABLE "LibraryItem" ADD COLUMN IF NOT EXISTS "ownerRemovedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "LibraryItem_deleteAfter_idx" ON "LibraryItem"("deleteAfter") WHERE "deleteAfter" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "LibraryReleaseRequest" (
  "id"                 TEXT         NOT NULL,
  "itemId"             TEXT         NOT NULL,
  "requesterId"        TEXT,
  "status"             TEXT         NOT NULL DEFAULT 'PENDING',
  "basis"              TEXT         NOT NULL,
  "firstPublishedYear" INTEGER,
  "composers"          JSONB        NOT NULL DEFAULT '[]',
  "copyright"          TEXT         NOT NULL,
  "rightsHolder"       TEXT,
  "rightsGrant"        TEXT         NOT NULL,
  "rightsGrantedAt"    TIMESTAMP(3) NOT NULL,
  "reason"             TEXT,
  "decidedById"        TEXT,
  "decidedAt"          TIMESTAMP(3),
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LibraryReleaseRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LibraryReleaseRequest_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "LibraryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "LibraryReleaseRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "LibraryReleaseRequest_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
DO $$
BEGIN
  ALTER TABLE "LibraryReleaseRequest" ADD CONSTRAINT "LibraryReleaseRequest_status_check" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "LibraryReleaseRequest" ADD CONSTRAINT "LibraryReleaseRequest_basis_check" CHECK ("basis" IN ('OWN', 'HISTORIC'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "LibraryReleaseRequest" ADD CONSTRAINT "LibraryReleaseRequest_copyright_check" CHECK ("copyright" IN ('PROTECTED', 'PUBLIC_DOMAIN'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
-- At most one open request per recording.
CREATE UNIQUE INDEX IF NOT EXISTS "LibraryReleaseRequest_one_pending" ON "LibraryReleaseRequest"("itemId") WHERE "status" = 'PENDING';
CREATE INDEX IF NOT EXISTS "LibraryReleaseRequest_status_createdAt_idx" ON "LibraryReleaseRequest"("status", "createdAt");

COMMIT;
