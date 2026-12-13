-- Digitisation shipping without pickup (docs/plans/digitisation-service.md,
-- "Drop-off shipping"): every new order ships with a prepaid label the
-- customer drops at an eligible carrier location. Each market has one
-- configured route per direction (customer -> lab, lab -> customer) with a
-- carrier account and one service, and stays OFF until three live checks
-- are recorded: a real price in the expected currency, a usable label, and
-- a drop-off point that accepted it.
-- Existing orders (COURIER_PICKUP) keep their data and flow.
-- Idempotent: safe to run on every deploy.

BEGIN;

CREATE TABLE IF NOT EXISTS "DigitisationRoute" (
  "id"                  TEXT         NOT NULL,
  -- Customer country (US, CH, DE, FR, GB) and direction INBOUND / RETURN.
  "market"              TEXT         NOT NULL,
  "direction"           TEXT         NOT NULL,
  "labCode"             TEXT         NOT NULL,
  "enabled"             BOOLEAN      NOT NULL DEFAULT false,
  -- EASYPOST (or UPS once a direct adapter exists).
  "provider"            TEXT         NOT NULL DEFAULT 'EASYPOST',
  "carrierAccountIds"   TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],
  "carrier"             TEXT,
  "service"             TEXT,
  -- Currency the carrier account bills in (checked by the rate check).
  "rateCurrency"        TEXT,
  -- Extra provider shipment options (incoterm, duty/billing payer...).
  "providerOptions"     JSONB        NOT NULL DEFAULT '{}'::jsonb,
  -- Cross-border: the confirmed customs treatment per case, originals
  -- returned and no return: { "RETURN": {...}, "NO_RETURN": {...} }, each
  -- { procedure, payer, dutyPercent, taxPercent, brokerageCents, currency,
  -- exemption, conditions }. Every charge is stated; none defaults to zero.
  "customs"             JSONB        NOT NULL DEFAULT '{}'::jsonb,
  -- Where the customer hands in the parcel: { "finder": "LINK", "carrierName", "url" } ("{postalCode}", "{country}" placeholders).
  "dropOff"             JSONB,
  -- The live checks: { "at", "by", "mode", "passed", ... } per check.
  "checks"              JSONB        NOT NULL DEFAULT '{}'::jsonb,
  "notes"               TEXT,
  "updatedById"         TEXT,
  "updatedAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DigitisationRoute_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "DigitisationRoute_market_direction_key" ON "DigitisationRoute"("market", "direction");

-- The five pilot markets, both directions, all OFF, all to Apollon's Swiss
-- lab. Every route but CH <-> CH crosses a border: customs procedure and
-- import-charges payer must be confirmed before it can be switched on.
INSERT INTO "DigitisationRoute" ("id", "market", "direction", "labCode", "rateCurrency")
VALUES
  ('route-ch-in',  'CH', 'INBOUND', 'CH', 'CHF'), ('route-ch-ret', 'CH', 'RETURN', 'CH', 'CHF'),
  ('route-us-in',  'US', 'INBOUND', 'CH', NULL),  ('route-us-ret', 'US', 'RETURN', 'CH', NULL),
  ('route-de-in',  'DE', 'INBOUND', 'CH', NULL),  ('route-de-ret', 'DE', 'RETURN', 'CH', NULL),
  ('route-fr-in',  'FR', 'INBOUND', 'CH', NULL),  ('route-fr-ret', 'FR', 'RETURN', 'CH', NULL),
  ('route-gb-in',  'GB', 'INBOUND', 'CH', NULL),  ('route-gb-ret', 'GB', 'RETURN', 'CH', NULL)
ON CONFLICT ("id") DO NOTHING;

-- New orders have no pickup day.
ALTER TABLE "DigitisationOrder" ALTER COLUMN "pickupDate" DROP NOT NULL;

-- A quote is for one route, account, service, parcel and declared value.
ALTER TABLE "DigitisationRateQuote" ADD COLUMN IF NOT EXISTS "provider" TEXT NOT NULL DEFAULT 'EASYPOST';
ALTER TABLE "DigitisationRateQuote" ADD COLUMN IF NOT EXISTS "routeId" TEXT;
ALTER TABLE "DigitisationRateQuote" ADD COLUMN IF NOT EXISTS "carrierAccountId" TEXT;
ALTER TABLE "DigitisationRateQuote" ADD COLUMN IF NOT EXISTS "declaredValueCents" INTEGER;
ALTER TABLE "DigitisationRateQuote" ADD COLUMN IF NOT EXISTS "parcel" JSONB;
ALTER TABLE "DigitisationRateQuote" ADD COLUMN IF NOT EXISTS "dropOff" JSONB;
ALTER TABLE "DigitisationRateQuote" ALTER COLUMN "easypostShipmentId" DROP NOT NULL;
-- A quote (and its EasyPost shipment) belongs to one order only.
ALTER TABLE "DigitisationRateQuote" ADD COLUMN IF NOT EXISTS "usedAt" TIMESTAMP(3);
ALTER TABLE "DigitisationRateQuote" ALTER COLUMN "easypostRateId" DROP NOT NULL;

-- A label bought for a route: what was quoted, when the purchase was asked
-- for (a timed-out purchase is looked up before any retry), customs forms
-- and the drop-off information.
ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "routeId" TEXT;
ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "carrierAccountId" TEXT;
ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "quotedCents" INTEGER;
ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "quotedCurrency" TEXT;
ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "purchaseRequestedAt" TIMESTAMP(3);
ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "forms" JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "dropOff" JSONB;
-- A higher carrier price an admin accepted for a held label (the lab pays
-- the difference; the customer is never charged more).
ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "approvedCostCents" INTEGER;
-- One live label per direction for drop-off orders.
CREATE UNIQUE INDEX IF NOT EXISTS "DigitisationShipment_route_live_key"
  ON "DigitisationShipment"("orderId", "direction") WHERE "routeId" IS NOT NULL AND "status" <> 'CANCELLED';

COMMIT;
