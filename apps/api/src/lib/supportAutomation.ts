import type { PrismaClient } from '@my-music-coach/database';
import { AUTO_RESOLVE_DAYS, AUTO_RESOLVE_WARN_DAYS, DAY_MS, REOPEN_DAYS, statusTimestamps } from './supportTickets.js';
import { queueCustomerTicketMail, queueStaffTicketMail } from './supportMail.js';
import { getFrontendUrl } from '../resolvers/payments.js';
import { logger } from '../utils/logger.js';

// Support timers (slice 5c), every 15 minutes. Each step claims its rows
// with a conditional update, so running twice (or on two API pods) never
// sends a mail twice.
//  1. First response overdue (1 business day): remind staff once.
//  2. Waiting for the customer 10 days: warn the customer once.
//  3. Waiting for the customer 14 days: resolve, tell the customer.
//  4. Resolved 30 days ago: close (no reopening after that).

const INCLUDE = { user: { select: { email: true, profile: { select: { displayName: true, notificationEmail: true } } } } } as const;

export async function runSupportAutomation(prisma: PrismaClient, now = new Date()) {
  const result = { reminded: 0, warned: 0, resolved: 0, closed: 0 };
  const frontendUrl = getFrontendUrl();

  const overdue = await prisma.supportTicket.findMany({
    where: { firstResponseAt: null, slaReminderSentAt: null, firstResponseDueAt: { lt: now }, status: { notIn: ['RESOLVED', 'CLOSED'] } },
  });
  for (const ticket of overdue) {
    await prisma.$transaction(async (tx: any) => {
      const claimed = await tx.supportTicket.updateMany({ where: { id: ticket.id, slaReminderSentAt: null }, data: { slaReminderSentAt: now } });
      if (!claimed.count) return;
      await queueStaffTicketMail(tx, ticket, 'First answer overdue', frontendUrl);
      result.reminded++;
    });
  }

  const toWarn = await prisma.supportTicket.findMany({
    where: { status: 'WAITING_CUSTOMER', autoResolveWarnedAt: null, waitingSince: { lt: new Date(now.getTime() - AUTO_RESOLVE_WARN_DAYS * DAY_MS) } },
    include: INCLUDE,
  });
  for (const ticket of toWarn) {
    await prisma.$transaction(async (tx: any) => {
      const claimed = await tx.supportTicket.updateMany({ where: { id: ticket.id, status: 'WAITING_CUSTOMER', autoResolveWarnedAt: null }, data: { autoResolveWarnedAt: now } });
      if (!claimed.count) return;
      const days = AUTO_RESOLVE_DAYS - AUTO_RESOLVE_WARN_DAYS;
      const note = `We are still waiting for your reply. If we do not hear from you within ${days} days, we will mark this request as resolved - you can still reopen it by replying.`;
      await tx.ticketMessage.create({ data: { ticketId: ticket.id, authorType: 'SYSTEM', body: note } });
      await queueCustomerTicketMail(tx, ticket, frontendUrl, { note });
      result.warned++;
    });
  }

  const toResolve = await prisma.supportTicket.findMany({
    where: { status: 'WAITING_CUSTOMER', waitingSince: { lt: new Date(now.getTime() - AUTO_RESOLVE_DAYS * DAY_MS) } },
    include: INCLUDE,
  });
  for (const ticket of toResolve) {
    await prisma.$transaction(async (tx: any) => {
      const claimed = await tx.supportTicket.updateMany({ where: { id: ticket.id, status: 'WAITING_CUSTOMER' }, data: { status: 'RESOLVED', ...statusTimestamps('RESOLVED', now) } });
      if (!claimed.count) return;
      await tx.ticketMessage.create({ data: { ticketId: ticket.id, authorType: 'SYSTEM', body: `Resolved automatically after ${AUTO_RESOLVE_DAYS} days without a reply. Reply within ${REOPEN_DAYS} days to reopen it.` } });
      await tx.ticketEvent.create({ data: { ticketId: ticket.id, actorType: 'SYSTEM', field: 'status', before: 'WAITING_CUSTOMER', after: 'RESOLVED' } });
      await queueCustomerTicketMail(tx, { ...ticket, status: 'RESOLVED' }, frontendUrl);
      result.resolved++;
    });
  }

  const toClose = await prisma.supportTicket.findMany({ where: { status: 'RESOLVED', resolvedAt: { lt: new Date(now.getTime() - REOPEN_DAYS * DAY_MS) } }, select: { id: true } });
  for (const ticket of toClose) {
    await prisma.$transaction(async (tx: any) => {
      const claimed = await tx.supportTicket.updateMany({ where: { id: ticket.id, status: 'RESOLVED' }, data: { status: 'CLOSED', closedAt: now } });
      if (!claimed.count) return;
      await tx.ticketEvent.create({ data: { ticketId: ticket.id, actorType: 'SYSTEM', field: 'status', before: 'RESOLVED', after: 'CLOSED' } });
      result.closed++;
    });
  }
  return result;
}

export function scheduleSupportAutomation(prisma: PrismaClient): void {
  const run = () =>
    runSupportAutomation(prisma).then(
      (result) => (result.reminded || result.warned || result.resolved || result.closed) && logger.info(result, 'support automation'),
      (error) => logger.error({ error }, 'support automation failed'),
    );
  setTimeout(run, 2 * 60 * 1000).unref();
  setInterval(run, 15 * 60 * 1000).unref();
}
