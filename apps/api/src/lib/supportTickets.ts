import { createHmac, timingSafeEqual } from 'crypto';

// Support tickets (slice 5c): the rules, pure and unit-tested. The resolver
// (resolvers/support.ts) and the timers (lib/supportAutomation.ts) use them.

export class TicketInputError extends Error {}

export const TICKET_TYPES = [
  { type: 'DELIVERY', label: 'Pickup or delivery' },
  { type: 'QUALITY', label: 'Quality of a recording' },
  { type: 'ORIGINALS', label: 'Return or donation of my originals' },
  { type: 'BILLING', label: 'Payment or refund' },
  { type: 'ACCOUNT', label: 'My account' },
  { type: 'OTHER', label: 'Something else' },
] as const;

export const TICKET_STATUSES = ['NEW', 'OPEN', 'WAITING_CUSTOMER', 'WAITING_CARRIER', 'WAITING_LAB', 'RESOLVED', 'CLOSED'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const STATUS_LABELS: Record<TicketStatus, string> = {
  NEW: 'Received',
  OPEN: 'We are on it',
  WAITING_CUSTOMER: 'Waiting for your reply',
  WAITING_CARRIER: 'Waiting for the courier',
  WAITING_LAB: 'With our studio',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

export const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export const RESOLUTION_CODES = [
  { code: 'ANSWERED', label: 'Question answered' },
  { code: 'REFUND', label: 'Refund' },
  { code: 'REDO_TRANSFER', label: 'Transfer redone' },
  { code: 'RESHIP', label: 'Sent again' },
  { code: 'CARRIER_CLAIM', label: 'Courier claim' },
  { code: 'NO_ACTION', label: 'No action needed' },
] as const;

// How long things wait before the timers act.
export const REOPEN_DAYS = 30; // a resolved ticket can be reopened by replying
export const AUTO_RESOLVE_WARN_DAYS = 10; // waiting for the customer: warn…
export const AUTO_RESOLVE_DAYS = 14; // …then resolve
export const MAX_GUEST_TICKETS_PER_DAY = 3;
export const MAX_BODY = 10_000;
export const MAX_ATTACHMENTS = 5;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'];

export const DAY_MS = 24 * 60 * 60 * 1000;

export function formatTicketNumber(year: number, sequence: number): string {
  return `MMC-S-${year}-${String(sequence).padStart(4, '0')}`;
}

// First response within one business day (Mon-Fri): a ticket opened on
// Friday afternoon is due Monday afternoon; on Saturday, Monday end of day.
export function firstResponseDue(createdAt: Date): Date {
  const due = new Date(createdAt);
  const weekday = due.getUTCDay(); // 0 Sun … 6 Sat
  if (weekday === 6 || weekday === 0) {
    due.setUTCDate(due.getUTCDate() + (weekday === 6 ? 2 : 1));
    due.setUTCHours(23, 59, 0, 0);
    return due;
  }
  due.setUTCDate(due.getUTCDate() + (weekday === 5 ? 3 : 1));
  return due;
}

export function isOverdue(ticket: { status: string; firstResponseAt: Date | null; firstResponseDueAt: Date }, now = new Date()): boolean {
  return !ticket.firstResponseAt && !['RESOLVED', 'CLOSED'].includes(ticket.status) && ticket.firstResponseDueAt < now;
}

export function cleanText(value: unknown, label: string, max: number, required = true): string {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!text && required) throw new TicketInputError(`${label} is empty.`);
  if (text.length > max) throw new TicketInputError(`${label} is too long (at most ${max} characters).`);
  return text;
}

export function isTicketType(value: unknown): boolean {
  return TICKET_TYPES.some((entry) => entry.type === value);
}

// What a customer's reply does to the status: a waiting or resolved ticket
// is open again (resolved only within REOPEN_DAYS); a closed one stays
// closed and the customer is asked to open a new request.
export function statusAfterCustomerReply(ticket: { status: string; resolvedAt: Date | null }, now = new Date()): TicketStatus {
  if (ticket.status === 'CLOSED') throw new TicketInputError('This request is closed - please open a new one.');
  if (ticket.status === 'RESOLVED') {
    if (ticket.resolvedAt && now.getTime() - ticket.resolvedAt.getTime() > REOPEN_DAYS * DAY_MS) {
      throw new TicketInputError('This request was resolved more than 30 days ago - please open a new one.');
    }
    return 'OPEN';
  }
  if (ticket.status === 'WAITING_CUSTOMER') return 'OPEN';
  return ticket.status as TicketStatus;
}

// Staff may move a ticket to any status but NEW.
export function checkStaffStatus(status: unknown): TicketStatus {
  if (!TICKET_STATUSES.includes(status as TicketStatus) || status === 'NEW') throw new TicketInputError('Choose a valid status.');
  return status as TicketStatus;
}

// Timestamps that go with a status change.
export function statusTimestamps(next: TicketStatus, now = new Date()) {
  return {
    waitingSince: next.startsWith('WAITING_') ? now : null,
    autoResolveWarnedAt: null,
    resolvedAt: next === 'RESOLVED' ? now : next === 'CLOSED' ? undefined : null,
    closedAt: next === 'CLOSED' ? now : null,
  };
}

// ── Guest access ────────────────────────────────────────────────────────────
// A guest reaches a ticket only with the key in the link we e-mail them.
function keyFor(ticketId: string): string {
  return createHmac('sha256', process.env.JWT_SECRET ?? '').update(`support-ticket:${ticketId}`).digest('base64url').slice(0, 32);
}
export function guestTicketKey(ticketId: string): string {
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is not set.');
  return keyFor(ticketId);
}
export function verifyGuestTicketKey(ticketId: string, key: unknown): boolean {
  if (typeof key !== 'string' || !process.env.JWT_SECRET) return false;
  const expected = Buffer.from(keyFor(ticketId));
  const given = Buffer.from(key);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ── Attachment links ────────────────────────────────────────────────────────
// Attachments are private: served only with a short-lived signed link that
// the API hands to people allowed to read the ticket.
export const ATTACHMENT_LINK_SECONDS = 2 * 60 * 60;
function attachmentSignature(messageId: string, index: number, exp: number) {
  return createHmac('sha256', process.env.JWT_SECRET ?? '').update(`support-attachment:${messageId}:${index}:${exp}`).digest('base64url');
}
export function attachmentUrl(messageId: string, index: number, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + ATTACHMENT_LINK_SECONDS;
  return `/api/support/attachments/${messageId}/${index}?t=${exp}.${attachmentSignature(messageId, index, exp)}`;
}
export function verifyAttachmentToken(messageId: string, index: number, token: unknown, now = Date.now()): boolean {
  if (typeof token !== 'string' || !process.env.JWT_SECRET) return false;
  const [expText, signature] = token.split('.');
  const exp = Number(expText);
  if (!Number.isInteger(exp) || exp * 1000 < now || !signature) return false;
  const expected = Buffer.from(attachmentSignature(messageId, index, exp));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
