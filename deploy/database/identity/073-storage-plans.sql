-- Teachers' own recordings, slice 3 (docs/plans/teacher-recordings.md):
-- paid storage plans on top of the free space.
--   StorageSubscription - one per person: the plan (extra bytes), the price
--     fixed at checkout in the person's currency, the Stripe subscription
--     and its period. When a plan ends while the person is above their
--     space, overQuotaSince starts the 10-day grace period; graceReminders
--     counts the e-mails sent (day 0, 5, 9) and graceDeletedAt marks the
--     day-10 deletion.
-- Plans and prices are AdminSettings (recordings.storage.plans, JSON;
-- recordings.storage.plansOnSale, "true" to sell).
BEGIN;

CREATE TABLE IF NOT EXISTS "StorageSubscription" (
  "id"                   TEXT         NOT NULL,
  "userId"               TEXT         NOT NULL,
  "plan"                 TEXT         NOT NULL,
  "bytes"                BIGINT       NOT NULL,
  "currency"             TEXT         NOT NULL,
  "amountCents"          INTEGER      NOT NULL,
  "status"               TEXT         NOT NULL,
  "stripeSubscriptionId" TEXT         NOT NULL,
  "stripeCustomerId"     TEXT,
  "currentPeriodEnd"     TIMESTAMP(3) NOT NULL,
  "cancelAtPeriodEnd"    BOOLEAN      NOT NULL DEFAULT false,
  "checkedAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "overQuotaSince"       TIMESTAMP(3),
  "graceReminders"       INTEGER      NOT NULL DEFAULT 0,
  "graceDeletedAt"       TIMESTAMP(3),
  "createdAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StorageSubscription_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "StorageSubscription_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "StorageSubscription_userId_key" ON "StorageSubscription"("userId");
CREATE UNIQUE INDEX IF NOT EXISTS "StorageSubscription_stripeSubscriptionId_key" ON "StorageSubscription"("stripeSubscriptionId");
DO $$
BEGIN
  ALTER TABLE "StorageSubscription" ADD CONSTRAINT "StorageSubscription_bytes_check" CHECK ("bytes" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

COMMIT;
