-- Digitisation service, Swiss pilot (docs/plans/digitisation-service.md,
-- "Swiss pilot"): Apollon Care AG sells and digitises new Swiss (CH/CHF)
-- orders through its own Stripe account; mymusic.coach stays the storefront.
--   DigitisationOrder.merchant           - LLC (every existing order, the
--                                           default) or APOLLON_CH. Set when
--                                           the order is created; a trigger
--                                           refuses any later change.
--   DigitisationOrder.merchantAccountRef - the Stripe account (acct_...) that
--                                           takes the payment; immutable too.
--   DigitisationOrder.deliveryMethod     - COURIER_PICKUP (EasyPost, as
--                                           before) or SWISS_POST_DROPOFF.
--   DigitisationShipment.provider        - EASYPOST or SWISS_POST; Swiss Post
--                                           labels have no EasyPost id.
--   DigitisationShipment.labelSha256     - a label PDF an admin attached
--                                           (Library store, served signed).
--   LibraryItem.digitisationOrderId      - the private recordings of an order.
-- Idempotent: safe to run on every deploy.

BEGIN;

ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "merchant" TEXT NOT NULL DEFAULT 'LLC';
ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "merchantAccountRef" TEXT;
ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "deliveryMethod" TEXT NOT NULL DEFAULT 'COURIER_PICKUP';

DO $$
BEGIN
  ALTER TABLE "DigitisationOrder" ADD CONSTRAINT "DigitisationOrder_merchant_check" CHECK ("merchant" IN ('LLC', 'APOLLON_CH'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "DigitisationOrder" ADD CONSTRAINT "DigitisationOrder_deliveryMethod_check" CHECK ("deliveryMethod" IN ('COURIER_PICKUP', 'SWISS_POST_DROPOFF'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
-- A pilot order always names the Stripe account that takes its money.
DO $$
BEGIN
  ALTER TABLE "DigitisationOrder" ADD CONSTRAINT "DigitisationOrder_merchantAccount_check" CHECK ("merchant" = 'LLC' OR "merchantAccountRef" IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS "DigitisationOrder_merchant_status_idx" ON "DigitisationOrder"("merchant", "status");

CREATE OR REPLACE FUNCTION "DigitisationOrder_merchant_immutable"() RETURNS trigger AS $$
BEGIN
  IF NEW."merchant" IS DISTINCT FROM OLD."merchant"
     OR NEW."merchantAccountRef" IS DISTINCT FROM OLD."merchantAccountRef"
     OR NEW."deliveryMethod" IS DISTINCT FROM OLD."deliveryMethod" THEN
    RAISE EXCEPTION 'The merchant of digitisation order % cannot be changed', OLD."number";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "DigitisationOrder_merchant_fixed" ON "DigitisationOrder";
CREATE TRIGGER "DigitisationOrder_merchant_fixed" BEFORE UPDATE ON "DigitisationOrder"
  FOR EACH ROW EXECUTE FUNCTION "DigitisationOrder_merchant_immutable"();

ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "provider" TEXT NOT NULL DEFAULT 'EASYPOST';
ALTER TABLE "DigitisationShipment" ALTER COLUMN "easypostShipmentId" DROP NOT NULL;
ALTER TABLE "DigitisationShipment" ADD COLUMN IF NOT EXISTS "labelSha256" TEXT;
-- One live label per direction and order (a cancelled one may be replaced).
CREATE UNIQUE INDEX IF NOT EXISTS "DigitisationShipment_live_direction_key"
  ON "DigitisationShipment"("orderId", "direction") WHERE "status" <> 'CANCELLED' AND "provider" = 'SWISS_POST';

ALTER TABLE "LibraryItem" ADD COLUMN IF NOT EXISTS "digitisationOrderId" TEXT;
DO $$
BEGIN
  ALTER TABLE "LibraryItem" ADD CONSTRAINT "LibraryItem_digitisationOrderId_fkey"
    FOREIGN KEY ("digitisationOrderId") REFERENCES "DigitisationOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS "LibraryItem_digitisationOrderId_idx" ON "LibraryItem"("digitisationOrderId");

COMMIT;
