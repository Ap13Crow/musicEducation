-- Digitisation: the customer's own carrier (user decision 2026-12-20).
-- Each leg is chosen separately:
--   DigitisationOrder.deliveryMethod - DROP_OFF (our prepaid label),
--     OWN_CARRIER (the customer sends the parcel with a carrier of their
--     choice), COURIER_PICKUP (orders from before 067).
--   DigitisationOrder.returnMethod   - LABEL (our prepaid return label) or
--     OWN_LABEL (the customer sends us a prepaid label of their carrier and
--     we hand the parcel over); null when the originals stay with us.
--   ownShipment - what the customer told us about their inbound parcel
--     ({ carrier, trackingNumber, shippedAt }), optional.
--   returnLabel - the customer's prepaid return label ({ sha256, name,
--     contentType, size, carrier, trackingNumber, uploadedAt }); the file is
--     in the Library store and only served signed.
-- Like the merchant, both methods are fixed when the order is created.
BEGIN;

ALTER TABLE "DigitisationOrder" DROP CONSTRAINT IF EXISTS "DigitisationOrder_deliveryMethod_check";
ALTER TABLE "DigitisationOrder" ADD CONSTRAINT "DigitisationOrder_deliveryMethod_check" CHECK ("deliveryMethod" IN ('COURIER_PICKUP', 'DROP_OFF', 'OWN_CARRIER'));

ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "returnMethod" TEXT;
ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "ownShipment" JSONB;
ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "returnLabel" JSONB;
DO $$
BEGIN
  ALTER TABLE "DigitisationOrder" ADD CONSTRAINT "DigitisationOrder_returnMethod_check" CHECK ("returnMethod" IS NULL OR "returnMethod" IN ('LABEL', 'OWN_LABEL'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE OR REPLACE FUNCTION "DigitisationOrder_merchant_immutable"() RETURNS trigger AS $$
BEGIN
  IF NEW."merchant" IS DISTINCT FROM OLD."merchant"
     OR NEW."merchantAccountRef" IS DISTINCT FROM OLD."merchantAccountRef"
     OR NEW."deliveryMethod" IS DISTINCT FROM OLD."deliveryMethod"
     OR (OLD."returnMethod" IS NOT NULL AND NEW."returnMethod" IS DISTINCT FROM OLD."returnMethod") THEN
    RAISE EXCEPTION 'The merchant or shipping method of digitisation order % cannot be changed', OLD."number";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Orders from before that get their originals back travel on our label.
UPDATE "DigitisationOrder" SET "returnMethod" = 'LABEL' WHERE "returnMethod" IS NULL AND "originalsChoice" = 'RETURN';

COMMIT;
