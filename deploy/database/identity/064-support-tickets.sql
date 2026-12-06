-- Digitisation service, slice 5c: support tickets on the site.
--   SupportTicket  - one customer request (number MMC-S-YYYY-NNNN), linked
--                    to an order, with status, priority, assignee and SLA
--                    timestamps. Guests (no account) reach theirs through a
--                    signed link mailed to them.
--   TicketMessage  - the conversation; internal = staff-only note
--   TicketEvent    - append-only audit of every change (trigger-enforced)
-- Also: MailOutboxKind SUPPORT, DigitisationOrder.refundedCents (partial
-- refunds from support never exceed what was paid).

ALTER TYPE "MailOutboxKind" ADD VALUE IF NOT EXISTS 'SUPPORT';

BEGIN;

ALTER TABLE "DigitisationOrder" ADD COLUMN IF NOT EXISTS "refundedCents" INTEGER NOT NULL DEFAULT 0;

CREATE SEQUENCE IF NOT EXISTS "SupportTicket_number_seq" START 1;

CREATE TABLE IF NOT EXISTS "SupportTicket" (
  "id"                    TEXT         NOT NULL,
  "number"                TEXT         NOT NULL,
  "userId"                TEXT,
  "guestEmail"            TEXT,
  "guestName"             TEXT,
  "type"                  TEXT         NOT NULL,
  "subject"               TEXT         NOT NULL,
  "status"                TEXT         NOT NULL DEFAULT 'NEW',
  "priority"              TEXT         NOT NULL DEFAULT 'NORMAL',
  "assigneeId"            TEXT,
  "orderId"               TEXT,
  "resolutionCode"        TEXT,
  "carrierClaimReference" TEXT,
  "firstResponseDueAt"    TIMESTAMP(3) NOT NULL,
  "firstResponseAt"       TIMESTAMP(3),
  "lastCustomerMessageAt" TIMESTAMP(3),
  "lastStaffMessageAt"    TIMESTAMP(3),
  "waitingSince"          TIMESTAMP(3),
  "slaReminderSentAt"     TIMESTAMP(3),
  "autoResolveWarnedAt"   TIMESTAMP(3),
  "resolvedAt"            TIMESTAMP(3),
  "closedAt"              TIMESTAMP(3),
  "createdAt"             TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SupportTicket_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SupportTicket_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "SupportTicket_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "DigitisationOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "SupportTicket_number_key" ON "SupportTicket"("number");
CREATE INDEX IF NOT EXISTS "SupportTicket_status_updatedAt_idx" ON "SupportTicket"("status", "updatedAt");
CREATE INDEX IF NOT EXISTS "SupportTicket_userId_idx" ON "SupportTicket"("userId");
CREATE INDEX IF NOT EXISTS "SupportTicket_guestEmail_idx" ON "SupportTicket"("guestEmail");
CREATE INDEX IF NOT EXISTS "SupportTicket_orderId_idx" ON "SupportTicket"("orderId");

CREATE TABLE IF NOT EXISTS "TicketMessage" (
  "id"          TEXT         NOT NULL,
  "ticketId"    TEXT         NOT NULL,
  "authorType"  TEXT         NOT NULL,
  "authorId"    TEXT,
  "body"        TEXT         NOT NULL,
  "attachments" JSONB        NOT NULL DEFAULT '[]'::jsonb,
  "internal"    BOOLEAN      NOT NULL DEFAULT false,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TicketMessage_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TicketMessage_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "SupportTicket"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "TicketMessage_ticketId_createdAt_idx" ON "TicketMessage"("ticketId", "createdAt");

CREATE TABLE IF NOT EXISTS "TicketEvent" (
  "id"        TEXT         NOT NULL,
  "ticketId"  TEXT         NOT NULL,
  "actorType" TEXT         NOT NULL,
  "actorId"   TEXT,
  "field"     TEXT         NOT NULL,
  "before"    TEXT,
  "after"     TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TicketEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TicketEvent_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "SupportTicket"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "TicketEvent_ticketId_createdAt_idx" ON "TicketEvent"("ticketId", "createdAt");

-- Messages and events are never changed or deleted: nothing is lost.
CREATE OR REPLACE FUNCTION "Support_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "TicketMessage_no_change" ON "TicketMessage";
CREATE TRIGGER "TicketMessage_no_change" BEFORE UPDATE OR DELETE ON "TicketMessage"
  FOR EACH ROW EXECUTE FUNCTION "Support_append_only"();
DROP TRIGGER IF EXISTS "TicketEvent_no_change" ON "TicketEvent";
CREATE TRIGGER "TicketEvent_no_change" BEFORE UPDATE OR DELETE ON "TicketEvent"
  FOR EACH ROW EXECUTE FUNCTION "Support_append_only"();

COMMIT;
