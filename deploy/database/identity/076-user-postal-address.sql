-- The account's own postal address (user decision 2026-12-20): saved in the
-- profile, private (only the person and our staff for an order), used to
-- fill in orders - the order's country follows it after the person
-- confirms it as the shipping address, or enters another one. First and
-- last name are separate fields (never one "full name").
BEGIN;

CREATE TABLE IF NOT EXISTS "UserPostalAddress" (
  "userId"     TEXT PRIMARY KEY REFERENCES "User"("id") ON DELETE CASCADE,
  "firstName"  TEXT NOT NULL,
  "lastName"   TEXT NOT NULL,
  "company"    TEXT,
  "street1"    TEXT NOT NULL,
  "street2"    TEXT,
  "postalCode" TEXT NOT NULL,
  "city"       TEXT NOT NULL,
  "region"     TEXT,
  "country"    TEXT NOT NULL CHECK ("country" ~ '^[A-Z]{2}$'),
  "phone"      TEXT,
  "updatedAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMIT;
