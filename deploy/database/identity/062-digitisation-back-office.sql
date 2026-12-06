-- Digitisation service, slice 5b: the admin back office.
--   DigitisationLab       - lab addresses, pickup days, routing, parcels
--   IntegrationCredential - courier API keys, AES-256-GCM encrypted
--                           (apps/api/src/lib/secretBox.ts)
--   PolicyDocument        - versioned terms, policies and guides
--                           (Markdown or PDF), drafts then published
--   AdminAuditLog         - who changed which setting, before and after
-- Seeds the Swiss and US labs, both closed: an admin fills in the address
-- and opens the Swiss lab (an open lab needs a full courier address).

BEGIN;

CREATE TABLE IF NOT EXISTS "DigitisationLab" (
  "code"               TEXT         NOT NULL,
  "enabled"            BOOLEAN      NOT NULL DEFAULT false,
  "name"               TEXT         NOT NULL,
  "legalName"          TEXT,
  "street1"            TEXT,
  "street2"            TEXT,
  "postalCode"         TEXT,
  "city"               TEXT,
  "region"             TEXT,
  "country"            TEXT         NOT NULL,
  "phone"              TEXT,
  "email"              TEXT,
  "routingCountries"   TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],
  "pickupDays"         INTEGER[]    NOT NULL DEFAULT ARRAY[1,2,3,4,5],
  "pickupLeadDays"     INTEGER      NOT NULL DEFAULT 2,
  "receivingHours"     TEXT,
  "inboundServices"    TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],
  "returnServices"     TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],
  "parcelPresets"      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  "notes"              TEXT,
  "updatedById"        TEXT,
  "updatedAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DigitisationLab_pkey" PRIMARY KEY ("code")
);

CREATE TABLE IF NOT EXISTS "IntegrationCredential" (
  "id"                  TEXT         NOT NULL,
  "provider"            TEXT         NOT NULL,
  "mode"                TEXT         NOT NULL,
  "secretCiphertext"    TEXT         NOT NULL,
  "last4"               TEXT         NOT NULL,
  "webhookCiphertext"   TEXT,
  "lastTestedAt"        TIMESTAMP(3),
  "lastTestOk"          BOOLEAN,
  "lastTestMessage"     TEXT,
  "updatedById"         TEXT,
  "createdAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "IntegrationCredential_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "IntegrationCredential_provider_mode_key"
  ON "IntegrationCredential"("provider", "mode");

CREATE TABLE IF NOT EXISTS "PolicyDocument" (
  "id"          TEXT         NOT NULL,
  "kind"        TEXT         NOT NULL,
  "version"     INTEGER      NOT NULL,
  "title"       TEXT         NOT NULL,
  "format"      TEXT         NOT NULL DEFAULT 'MARKDOWN',
  "body"        TEXT,
  "fileSha256"  TEXT,
  "fileName"    TEXT,
  "effectiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "publishedAt" TIMESTAMP(3),
  "createdById" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PolicyDocument_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PolicyDocument_kind_version_key" ON "PolicyDocument"("kind", "version");
CREATE INDEX IF NOT EXISTS "PolicyDocument_kind_publishedAt_idx" ON "PolicyDocument"("kind", "publishedAt");

CREATE TABLE IF NOT EXISTS "AdminAuditLog" (
  "id"        TEXT         NOT NULL,
  "actorId"   TEXT,
  "area"      TEXT         NOT NULL,
  "action"    TEXT         NOT NULL,
  "target"    TEXT,
  "before"    JSONB,
  "after"     JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdminAuditLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "AdminAuditLog_createdAt_idx" ON "AdminAuditLog"("createdAt");
CREATE INDEX IF NOT EXISTS "AdminAuditLog_area_createdAt_idx" ON "AdminAuditLog"("area", "createdAt");

INSERT INTO "DigitisationLab" ("code", "enabled", "name", "country", "routingCountries", "inboundServices", "returnServices", "parcelPresets")
VALUES
  ('CH', false, 'mymusic.coach lab Switzerland', 'CH', ARRAY['US','FR','DE','GB','CH'],
   ARRAY['DHL Express Worldwide'], ARRAY['DHL Express Worldwide'],
   '[{"name":"Small box","maxItems":10,"lengthCm":35,"widthCm":25,"heightCm":15,"weightKg":3},
     {"name":"Medium box","maxItems":30,"lengthCm":40,"widthCm":35,"heightCm":35,"weightKg":10},
     {"name":"Large box","maxItems":60,"lengthCm":45,"widthCm":45,"heightCm":40,"weightKg":20}]'::jsonb),
  ('US', false, 'mymusic.coach lab United States', 'US', ARRAY['US'],
   ARRAY['UPS Ground','USPS Priority Mail'], ARRAY['UPS Ground','USPS Priority Mail'],
   '[{"name":"Small box","maxItems":10,"lengthCm":35,"widthCm":25,"heightCm":15,"weightKg":3},
     {"name":"Medium box","maxItems":30,"lengthCm":40,"widthCm":35,"heightCm":35,"weightKg":10}]'::jsonb)
ON CONFLICT ("code") DO NOTHING;

COMMIT;
