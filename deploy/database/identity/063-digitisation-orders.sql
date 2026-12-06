-- Digitisation service, slice 3: orders, checkout and the order timeline.
--   DigitisationOrder      - one customer order (number MMC-D-YYYY-NNNN),
--                            with the quote, addresses, pickup date and the
--                            policy versions the customer accepted
--   DigitisationOrderLine  - the priced lines, snapshotted at checkout
--   OrderEvent             - append-only timeline; customerVisible events
--                            are shown on the order page (and mailed)
-- Enum values: CheckoutOrderItemType DIGITISATION, MailOutboxKind
-- DIGITISATION (ADD VALUE runs outside the transaction below).

ALTER TYPE "CheckoutOrderItemType" ADD VALUE IF NOT EXISTS 'DIGITISATION';
ALTER TYPE "MailOutboxKind" ADD VALUE IF NOT EXISTS 'DIGITISATION';

BEGIN;

CREATE SEQUENCE IF NOT EXISTS "DigitisationOrder_number_seq" START 1;

CREATE TABLE IF NOT EXISTS "DigitisationOrder" (
  "id"                 TEXT         NOT NULL,
  "number"             TEXT         NOT NULL,
  "userId"             TEXT         NOT NULL,
  "labCode"            TEXT         NOT NULL,
  "country"            TEXT         NOT NULL,
  "currency"           TEXT         NOT NULL,
  "status"             TEXT         NOT NULL DEFAULT 'PENDING_PAYMENT',
  "originalsChoice"    TEXT         NOT NULL,
  "pickupAddress"      JSONB        NOT NULL,
  "returnAddress"      JSONB,
  "pickupDate"         TEXT         NOT NULL,
  "declaredValueCents" INTEGER      NOT NULL DEFAULT 0,
  "insured"            BOOLEAN      NOT NULL DEFAULT false,
  "priceVersionId"     TEXT         NOT NULL,
  "quote"              JSONB        NOT NULL,
  "totalCents"         INTEGER      NOT NULL,
  "acceptedPolicies"   JSONB        NOT NULL DEFAULT '[]'::jsonb,
  "customerNotes"      TEXT,
  "checkoutOrderId"    TEXT,
  "paidAt"             TIMESTAMP(3),
  "cancelledAt"        TIMESTAMP(3),
  "refundedAt"         TIMESTAMP(3),
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DigitisationOrder_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DigitisationOrder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "DigitisationOrder_checkoutOrderId_fkey" FOREIGN KEY ("checkoutOrderId") REFERENCES "CheckoutOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "DigitisationOrder_number_key" ON "DigitisationOrder"("number");
CREATE UNIQUE INDEX IF NOT EXISTS "DigitisationOrder_checkoutOrderId_key" ON "DigitisationOrder"("checkoutOrderId");
CREATE INDEX IF NOT EXISTS "DigitisationOrder_userId_createdAt_idx" ON "DigitisationOrder"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "DigitisationOrder_status_createdAt_idx" ON "DigitisationOrder"("status", "createdAt");

CREATE TABLE IF NOT EXISTS "DigitisationOrderLine" (
  "id"           TEXT    NOT NULL,
  "orderId"      TEXT    NOT NULL,
  "position"     INTEGER NOT NULL,
  "sku"          TEXT    NOT NULL,
  "label"        TEXT    NOT NULL,
  "quantity"     INTEGER NOT NULL,
  "unitCents"    INTEGER NOT NULL,
  "totalCents"   INTEGER NOT NULL,
  CONSTRAINT "DigitisationOrderLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DigitisationOrderLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "DigitisationOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "DigitisationOrderLine_orderId_idx" ON "DigitisationOrderLine"("orderId");

CREATE TABLE IF NOT EXISTS "OrderEvent" (
  "id"              TEXT         NOT NULL,
  "orderId"         TEXT         NOT NULL,
  "type"            TEXT         NOT NULL,
  "message"         TEXT         NOT NULL,
  "customerVisible" BOOLEAN      NOT NULL DEFAULT true,
  "actorId"         TEXT,
  "data"            JSONB,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OrderEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "DigitisationOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "OrderEvent_orderId_createdAt_idx" ON "OrderEvent"("orderId", "createdAt");

-- The timeline is append-only: rows are never changed or deleted.
CREATE OR REPLACE FUNCTION "OrderEvent_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'OrderEvent rows are append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "OrderEvent_no_change" ON "OrderEvent";
CREATE TRIGGER "OrderEvent_no_change" BEFORE UPDATE OR DELETE ON "OrderEvent"
  FOR EACH ROW EXECUTE FUNCTION "OrderEvent_append_only"();

COMMIT;
