-- Support requests about the quality of a digitised recording point at the
-- recordings themselves (docs/plans/digitisation-service.md, "Support"):
-- TicketMessage.recordings - [{ itemId, title, at, note }], the customer's
-- own private recordings of the ticket's order, with where the problem is.
-- Staff open them in the Library (admins can play private recordings); the
-- recordings stay private. Idempotent: safe to run on every deploy.

BEGIN;

ALTER TABLE "TicketMessage" ADD COLUMN IF NOT EXISTS "recordings" JSONB NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
