-- Digitisation service, slice 2: versioned price lists for the
-- /library/digitise configurator (apps/api/src/lib/digitisationPricing.ts).
-- An admin edit publishes a new version; orders keep the version they were
-- quoted on. Seeded with the launch price list (premium craft, 2026-12-06).

BEGIN;

CREATE TABLE IF NOT EXISTS "DigitisationPriceVersion" (
  "id"          TEXT         NOT NULL,
  "rules"       JSONB        NOT NULL,
  "note"        TEXT,
  "createdById" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DigitisationPriceVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "DigitisationPriceVersion_createdAt_idx" ON "DigitisationPriceVersion"("createdAt");

CREATE TABLE IF NOT EXISTS "DigitisationPrice" (
  "id"          TEXT    NOT NULL,
  "versionId"   TEXT    NOT NULL,
  "sku"         TEXT    NOT NULL,
  "currency"    TEXT    NOT NULL,
  "amountCents" INTEGER NOT NULL,
  "active"      BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT "DigitisationPrice_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DigitisationPrice_versionId_fkey" FOREIGN KEY ("versionId")
    REFERENCES "DigitisationPriceVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "DigitisationPrice_versionId_sku_currency_key"
  ON "DigitisationPrice"("versionId", "sku", "currency");

-- Launch price list (only on a fresh install; later edits are new versions).
INSERT INTO "DigitisationPriceVersion" ("id", "rules", "note", "createdAt")
VALUES ('dpv-initial',
  '{"discountTiers":[{"minItems":10,"percent":10},{"minItems":25,"percent":15},{"minItems":50,"percent":20}],"shippingBufferPercent":5,"insurancePercent":2}',
  'Launch price list', '2026-12-06T00:00:00Z')
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "DigitisationPrice" ("id", "versionId", "sku", "currency", "amountCents") VALUES
  ('dp-initial-cassette-usd', 'dpv-initial', 'CASSETTE', 'USD', 3600),
  ('dp-initial-cassette-eur', 'dpv-initial', 'CASSETTE', 'EUR', 3400),
  ('dp-initial-cassette-gbp', 'dpv-initial', 'CASSETTE', 'GBP', 2900),
  ('dp-initial-cassette-chf', 'dpv-initial', 'CASSETTE', 'CHF', 3400),
  ('dp-initial-cassette_long-usd', 'dpv-initial', 'CASSETTE_LONG', 'USD', 1000),
  ('dp-initial-cassette_long-eur', 'dpv-initial', 'CASSETTE_LONG', 'EUR', 900),
  ('dp-initial-cassette_long-gbp', 'dpv-initial', 'CASSETTE_LONG', 'GBP', 800),
  ('dp-initial-cassette_long-chf', 'dpv-initial', 'CASSETTE_LONG', 'CHF', 900),
  ('dp-initial-vinyl_lp-usd', 'dpv-initial', 'VINYL_LP', 'USD', 3600),
  ('dp-initial-vinyl_lp-eur', 'dpv-initial', 'VINYL_LP', 'EUR', 3400),
  ('dp-initial-vinyl_lp-gbp', 'dpv-initial', 'VINYL_LP', 'GBP', 2900),
  ('dp-initial-vinyl_lp-chf', 'dpv-initial', 'VINYL_LP', 'CHF', 3400),
  ('dp-initial-vinyl_single-usd', 'dpv-initial', 'VINYL_SINGLE', 'USD', 1800),
  ('dp-initial-vinyl_single-eur', 'dpv-initial', 'VINYL_SINGLE', 'EUR', 1700),
  ('dp-initial-vinyl_single-gbp', 'dpv-initial', 'VINYL_SINGLE', 'GBP', 1500),
  ('dp-initial-vinyl_single-chf', 'dpv-initial', 'VINYL_SINGLE', 'CHF', 1700),
  ('dp-initial-shellac_78-usd', 'dpv-initial', 'SHELLAC_78', 'USD', 3000),
  ('dp-initial-shellac_78-eur', 'dpv-initial', 'SHELLAC_78', 'EUR', 2800),
  ('dp-initial-shellac_78-gbp', 'dpv-initial', 'SHELLAC_78', 'GBP', 2400),
  ('dp-initial-shellac_78-chf', 'dpv-initial', 'SHELLAC_78', 'CHF', 2800),
  ('dp-initial-audio_cd-usd', 'dpv-initial', 'AUDIO_CD', 'USD', 900),
  ('dp-initial-audio_cd-eur', 'dpv-initial', 'AUDIO_CD', 'EUR', 900),
  ('dp-initial-audio_cd-gbp', 'dpv-initial', 'AUDIO_CD', 'GBP', 800),
  ('dp-initial-audio_cd-chf', 'dpv-initial', 'AUDIO_CD', 'CHF', 900),
  ('dp-initial-restoration-usd', 'dpv-initial', 'RESTORATION', 'USD', 1400),
  ('dp-initial-restoration-eur', 'dpv-initial', 'RESTORATION', 'EUR', 1300),
  ('dp-initial-restoration-gbp', 'dpv-initial', 'RESTORATION', 'GBP', 1100),
  ('dp-initial-restoration-chf', 'dpv-initial', 'RESTORATION', 'CHF', 1300),
  ('dp-initial-remaster-usd', 'dpv-initial', 'REMASTER', 'USD', 4900),
  ('dp-initial-remaster-eur', 'dpv-initial', 'REMASTER', 'EUR', 4500),
  ('dp-initial-remaster-gbp', 'dpv-initial', 'REMASTER', 'GBP', 3900),
  ('dp-initial-remaster-chf', 'dpv-initial', 'REMASTER', 'CHF', 4500),
  ('dp-initial-custom_hour-usd', 'dpv-initial', 'CUSTOM_HOUR', 'USD', 9500),
  ('dp-initial-custom_hour-eur', 'dpv-initial', 'CUSTOM_HOUR', 'EUR', 8900),
  ('dp-initial-custom_hour-gbp', 'dpv-initial', 'CUSTOM_HOUR', 'GBP', 7900),
  ('dp-initial-custom_hour-chf', 'dpv-initial', 'CUSTOM_HOUR', 'CHF', 8900),
  ('dp-initial-usb_stick-usd', 'dpv-initial', 'USB_STICK', 'USD', 1900),
  ('dp-initial-usb_stick-eur', 'dpv-initial', 'USB_STICK', 'EUR', 1800),
  ('dp-initial-usb_stick-gbp', 'dpv-initial', 'USB_STICK', 'GBP', 1500),
  ('dp-initial-usb_stick-chf', 'dpv-initial', 'USB_STICK', 'CHF', 1800),
  ('dp-initial-cd_copy-usd', 'dpv-initial', 'CD_COPY', 'USD', 900),
  ('dp-initial-cd_copy-eur', 'dpv-initial', 'CD_COPY', 'EUR', 900),
  ('dp-initial-cd_copy-gbp', 'dpv-initial', 'CD_COPY', 'GBP', 800),
  ('dp-initial-cd_copy-chf', 'dpv-initial', 'CD_COPY', 'CHF', 900),
  ('dp-initial-handling-usd', 'dpv-initial', 'HANDLING', 'USD', 1500),
  ('dp-initial-handling-eur', 'dpv-initial', 'HANDLING', 'EUR', 1400),
  ('dp-initial-handling-gbp', 'dpv-initial', 'HANDLING', 'GBP', 1200),
  ('dp-initial-handling-chf', 'dpv-initial', 'HANDLING', 'CHF', 1400)
ON CONFLICT ("id") DO NOTHING;

COMMIT;
