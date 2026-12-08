-- Digitisation service, slice 4: EasyPost shipping.
--   DigitisationRateQuote - a courier rate offered at checkout (EasyPost
--                           shipment + rate id, the raw carrier price and
--                           the price in the order currency). The order
--                           refers to the chosen ones; they expire.
--   DigitisationShipment  - a bought label: pickup (INBOUND) or return of
--                           the originals (RETURN), with pickup, tracking
--                           and the carrier's status history.
--   DigitisationOrder     - retry state of the automatic label + pickup
--                           booking after payment.

BEGIN;

CREATE TABLE IF NOT EXISTS "DigitisationRateQuote" (
  "id"                 TEXT         NOT NULL,
  "userId"             TEXT,
  "leg"                TEXT         NOT NULL,
  "mode"               TEXT         NOT NULL,
  "labCode"            TEXT         NOT NULL,
  "easypostShipmentId" TEXT         NOT NULL,
  "easypostRateId"     TEXT         NOT NULL,
  "carrier"            TEXT         NOT NULL,
  "service"            TEXT         NOT NULL,
  "deliveryDays"       INTEGER,
  "rawCents"           INTEGER      NOT NULL,
  "rawCurrency"        TEXT         NOT NULL,
  "amountCents"        INTEGER      NOT NULL,
  "currency"           TEXT         NOT NULL,
  "addressHash"        TEXT         NOT NULL,
  "expiresAt"          TIMESTAMP(3) NOT NULL,
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DigitisationRateQuote_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "DigitisationRateQuote_userId_createdAt_idx" ON "DigitisationRateQuote"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "DigitisationRateQuote_expiresAt_idx" ON "DigitisationRateQuote"("expiresAt");

CREATE TABLE IF NOT EXISTS "DigitisationShipment" (
  "id"                 TEXT         NOT NULL,
  "orderId"            TEXT         NOT NULL,
  "direction"          TEXT         NOT NULL,
  "mode"               TEXT         NOT NULL,
  "carrier"            TEXT         NOT NULL,
  "service"            TEXT         NOT NULL,
  "easypostShipmentId" TEXT         NOT NULL,
  "easypostRateId"     TEXT,
  "easypostPickupId"   TEXT,
  "pickupConfirmation" TEXT,
  "trackingCode"       TEXT,
  "trackingUrl"        TEXT,
  "labelUrl"           TEXT,
  "status"             TEXT         NOT NULL DEFAULT 'CREATED',
  "costCents"          INTEGER,
  "costCurrency"       TEXT,
  "insuredCents"       INTEGER,
  "events"             JSONB        NOT NULL DEFAULT '[]'::jsonb,
  "lastError"          TEXT,
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DigitisationShipment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DigitisationShipment_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "DigitisationOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "DigitisationShipment_easypostShipmentId_key" ON "DigitisationShipment"("easypostShipmentId");
CREATE INDEX IF NOT EXISTS "DigitisationShipment_orderId_idx" ON "DigitisationShipment"("orderId");
CREATE INDEX IF NOT EXISTS "DigitisationShipment_trackingCode_idx" ON "DigitisationShipment"("trackingCode");

ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "shippingAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "shippingRetryAt" TIMESTAMP(3);
ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "shippingError" TEXT;
CREATE INDEX IF NOT EXISTS "DigitisationOrder_status_shippingRetryAt_idx" ON "DigitisationOrder"("status", "shippingRetryAt");

-- 062 seeded the labs' courier services with readable names, which never
-- match EasyPost's codes. Same choice, EasyPost names ("Carrier" or
-- "Carrier:Service") - only where an admin has not changed them yet.
-- The US lab also gets USPS Ground Advantage: the EasyPost account has no
-- UPS, so without it customers would see USPS Priority only.
UPDATE "DigitisationLab" SET "inboundServices" = ARRAY['USPS:GroundAdvantage', 'USPS:Priority', 'UPS:Ground'], "returnServices" = ARRAY['USPS:GroundAdvantage', 'USPS:Priority', 'UPS:Ground']
  WHERE "code" = 'US' AND "inboundServices" = ARRAY['UPS Ground', 'USPS Priority Mail'] AND "returnServices" = ARRAY['UPS Ground', 'USPS Priority Mail'];
UPDATE "DigitisationLab" SET "inboundServices" = ARRAY['DHLExpress'], "returnServices" = ARRAY['DHLExpress']
  WHERE "code" = 'CH' AND "inboundServices" = ARRAY['DHL Express Worldwide'] AND "returnServices" = ARRAY['DHL Express Worldwide'];

COMMIT;
