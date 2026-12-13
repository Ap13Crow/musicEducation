-- Blog, slice 2 (docs/plans/blog.md): comments and moderation.
--   BlogComment         - a comment on a published post, or a reply to one
--                         (one level deep: parentId points at a top-level
--                         comment). status:
--                           VISIBLE - shown under the post
--                           HELD    - the filter held it, or 3 people
--                                     reported it; hidden until an admin
--                                     releases it
--                           REMOVED - taken down by an admin (kept, with
--                                     the reason the author sees)
--                           DELETED - deleted by its author (kept, hidden)
--   BlogCommentReport   - "report this comment": one per person and
--                         comment; resolved when an admin decides.
--   BlogCommentBan      - people an admin has blocked from commenting.
--   UserProfile.blogCommentEmailEnabled - e-mail me about comments on my
--                         posts and replies to my comments.
--   MailOutboxKind BLOG - those e-mails, and removal notices.
-- Filter and admin decisions on comments go to ModerationDecision with
-- targetType BLOG_COMMENT. Idempotent: safe to run on every deploy.

ALTER TYPE "MailOutboxKind" ADD VALUE IF NOT EXISTS 'BLOG';

BEGIN;

CREATE TABLE IF NOT EXISTS "BlogComment" (
  "id"            TEXT         NOT NULL,
  "postId"        TEXT         NOT NULL,
  "authorId"      TEXT         NOT NULL,
  "parentId"      TEXT,
  "body"          TEXT         NOT NULL,
  "status"        TEXT         NOT NULL DEFAULT 'VISIBLE',
  "heldReasons"   JSONB        NOT NULL DEFAULT '[]',
  "reportCount"   INTEGER      NOT NULL DEFAULT 0,
  "editedAt"      TIMESTAMP(3),
  -- When the post author / replied-to person were e-mailed (once, when
  -- the comment first became visible).
  "notifiedAt"    TIMESTAMP(3),
  "removedAt"     TIMESTAMP(3),
  "removedById"   TEXT,
  "removedReason" TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BlogComment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BlogComment_postId_fkey" FOREIGN KEY ("postId") REFERENCES "BlogPost"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "BlogComment_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "BlogComment_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "BlogComment"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "BlogComment_postId_createdAt_idx" ON "BlogComment"("postId", "createdAt");
CREATE INDEX IF NOT EXISTS "BlogComment_authorId_createdAt_idx" ON "BlogComment"("authorId", "createdAt");
CREATE INDEX IF NOT EXISTS "BlogComment_status_updatedAt_idx" ON "BlogComment"("status", "updatedAt");
DO $$
BEGIN
  ALTER TABLE "BlogComment" ADD CONSTRAINT "BlogComment_status_check" CHECK ("status" IN ('VISIBLE', 'HELD', 'REMOVED', 'DELETED'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "BlogComment" ADD CONSTRAINT "BlogComment_removed_check" CHECK ("status" <> 'REMOVED' OR ("removedAt" IS NOT NULL AND "removedReason" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "BlogComment" ADD CONSTRAINT "BlogComment_not_own_parent" CHECK ("parentId" IS NULL OR "parentId" <> "id");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "BlogCommentReport" (
  "id"           TEXT         NOT NULL,
  "commentId"    TEXT         NOT NULL,
  "reporterId"   TEXT         NOT NULL,
  "reason"       TEXT         NOT NULL,
  "resolvedAt"   TIMESTAMP(3),
  "resolvedById" TEXT,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BlogCommentReport_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BlogCommentReport_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "BlogComment"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "BlogCommentReport_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "BlogCommentReport_commentId_reporterId_key" ON "BlogCommentReport"("commentId", "reporterId");
DO $$
BEGIN
  ALTER TABLE "BlogCommentReport" ADD CONSTRAINT "BlogCommentReport_reason_check" CHECK ("reason" IN ('HATE', 'HARASSMENT', 'SPAM', 'OFF_TOPIC', 'OTHER'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "BlogCommentBan" (
  "userId"      TEXT         NOT NULL,
  "reason"      TEXT         NOT NULL,
  "createdById" TEXT         NOT NULL,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BlogCommentBan_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "BlogCommentBan_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "UserProfile" ADD COLUMN IF NOT EXISTS "blogCommentEmailEnabled" BOOLEAN NOT NULL DEFAULT true;

COMMIT;
