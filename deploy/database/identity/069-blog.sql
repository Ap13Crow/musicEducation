-- Blog, slice 1 (docs/plans/blog.md): posts and articles written by teachers
-- and admins, published without an editor, checked by the content filter
-- before they go live, removable by admins.
--   BlogPost            - one post (short) or article (long). status:
--                           DRAFT     - only the author (and admins) see it
--                           PUBLISHED - public at /blog/<slug>
--                           HELD      - the filter held it; hidden until an
--                                       admin releases it or the author edits
--                           REMOVED   - taken down by an admin (kept for the
--                                       record, never shown)
--                           DELETED   - deleted by its author (kept, hidden)
--   BlogRevision        - every saved version, append-only.
--   ModerationDecision  - every filter or admin decision on a post (later
--                         also comments), append-only.
--   ModerationRule      - admin-defined filter rules (regex on words and
--                         phrases, or link domains), on top of the built-in
--                         rules in apps/api/src/lib/contentFilter.ts.
-- Idempotent: safe to run on every deploy.

BEGIN;

CREATE TABLE IF NOT EXISTS "BlogPost" (
  "id"             TEXT         NOT NULL,
  "kind"           TEXT         NOT NULL,
  "slug"           TEXT         NOT NULL,
  "shortId"        TEXT         NOT NULL DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 8),
  "authorId"       TEXT         NOT NULL,
  "title"          TEXT         NOT NULL,
  "summary"        TEXT,
  "body"           TEXT         NOT NULL,
  "coverImageUrl"  TEXT,
  "coverImageAlt"  TEXT,
  "category"       TEXT         NOT NULL,
  "tags"           TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],
  "language"       TEXT         NOT NULL DEFAULT 'en',
  "status"         TEXT         NOT NULL DEFAULT 'DRAFT',
  "readingMinutes" INTEGER      NOT NULL DEFAULT 1,
  "version"        INTEGER      NOT NULL DEFAULT 1,
  "heldReasons"    TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],
  "publishedAt"    TIMESTAMP(3),
  "contentUpdatedAt" TIMESTAMP(3),
  "removedAt"      TIMESTAMP(3),
  "removedById"    TEXT,
  "removedReason"  TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BlogPost_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BlogPost_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "BlogPost_slug_key" ON "BlogPost"("slug");
CREATE UNIQUE INDEX IF NOT EXISTS "BlogPost_shortId_key" ON "BlogPost"("shortId");
CREATE INDEX IF NOT EXISTS "BlogPost_status_publishedAt_idx" ON "BlogPost"("status", "publishedAt");
CREATE INDEX IF NOT EXISTS "BlogPost_authorId_status_idx" ON "BlogPost"("authorId", "status");
DO $$
BEGIN
  ALTER TABLE "BlogPost" ADD CONSTRAINT "BlogPost_kind_check" CHECK ("kind" IN ('POST', 'ARTICLE'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "BlogPost" ADD CONSTRAINT "BlogPost_status_check" CHECK ("status" IN ('DRAFT', 'PUBLISHED', 'HELD', 'REMOVED', 'DELETED'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
-- A removed post always says who removed it and why.
DO $$
BEGIN
  ALTER TABLE "BlogPost" ADD CONSTRAINT "BlogPost_removed_check" CHECK ("status" <> 'REMOVED' OR ("removedAt" IS NOT NULL AND "removedReason" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "BlogRevision" (
  "id"            TEXT         NOT NULL,
  "postId"        TEXT         NOT NULL,
  "version"       INTEGER      NOT NULL,
  "editorId"      TEXT,
  "title"         TEXT         NOT NULL,
  "summary"       TEXT,
  "body"          TEXT         NOT NULL,
  "coverImageUrl" TEXT,
  "category"      TEXT         NOT NULL,
  "tags"          TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BlogRevision_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BlogRevision_postId_fkey" FOREIGN KEY ("postId") REFERENCES "BlogPost"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "BlogRevision_postId_version_key" ON "BlogRevision"("postId", "version");

CREATE TABLE IF NOT EXISTS "ModerationDecision" (
  "id"         TEXT         NOT NULL,
  "targetType" TEXT         NOT NULL,
  "targetId"   TEXT         NOT NULL,
  "outcome"    TEXT         NOT NULL,
  "stage"      TEXT         NOT NULL,
  "reasons"    JSONB        NOT NULL DEFAULT '[]'::jsonb,
  "actorId"    TEXT,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ModerationDecision_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ModerationDecision_target_idx" ON "ModerationDecision"("targetType", "targetId", "createdAt");
DO $$
BEGIN
  ALTER TABLE "ModerationDecision" ADD CONSTRAINT "ModerationDecision_outcome_check" CHECK ("outcome" IN ('ALLOW', 'HOLD', 'BLOCK', 'RELEASE', 'REMOVE'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "ModerationRule" (
  "id"          TEXT         NOT NULL,
  "kind"        TEXT         NOT NULL,
  "pattern"     TEXT         NOT NULL,
  "action"      TEXT         NOT NULL,
  "category"    TEXT         NOT NULL,
  "note"        TEXT,
  "enabled"     BOOLEAN      NOT NULL DEFAULT true,
  "createdById" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ModerationRule_pkey" PRIMARY KEY ("id")
);
DO $$
BEGIN
  ALTER TABLE "ModerationRule" ADD CONSTRAINT "ModerationRule_kind_check" CHECK ("kind" IN ('TEXT', 'DOMAIN'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "ModerationRule" ADD CONSTRAINT "ModerationRule_action_check" CHECK ("action" IN ('HOLD', 'BLOCK', 'ALLOW'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Revisions and decisions are the record: never changed or deleted.
CREATE OR REPLACE FUNCTION "Blog_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "BlogRevision_no_change" ON "BlogRevision";
CREATE TRIGGER "BlogRevision_no_change" BEFORE UPDATE OR DELETE ON "BlogRevision"
  FOR EACH ROW EXECUTE FUNCTION "Blog_append_only"();
DROP TRIGGER IF EXISTS "ModerationDecision_no_change" ON "ModerationDecision";
CREATE TRIGGER "ModerationDecision_no_change" BEFORE UPDATE OR DELETE ON "ModerationDecision"
  FOR EACH ROW EXECUTE FUNCTION "Blog_append_only"();

COMMIT;
