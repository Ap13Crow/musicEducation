import { GraphQLError } from 'graphql';
import { requireAuth, requireRole } from '../middleware/auth.js';
import type { GraphQLContext } from '../types.js';
import {
  ATTACHMENT_TYPES,
  DAY_MS,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_BODY,
  MAX_GUEST_TICKETS_PER_DAY,
  PRIORITIES,
  REOPEN_DAYS,
  RESOLUTION_CODES,
  STATUS_LABELS,
  TICKET_TYPES,
  TicketInputError,
  attachmentUrl,
  checkStaffStatus,
  cleanText,
  firstResponseDue,
  formatTicketNumber,
  guestTicketKey,
  isOverdue,
  isTicketType,
  statusAfterCustomerReply,
  statusTimestamps,
  verifyGuestTicketKey,
  type TicketStatus,
} from '../lib/supportTickets.js';
import { queueCustomerTicketMail, queueStaffTicketMail, STAFF_EMAIL_SETTING } from '../lib/supportMail.js';
import { STATUS_LABELS as ORDER_STATUS_LABELS, type OrderStatus } from '../lib/digitisationOrders.js';
import { isValidEmail } from '../lib/mailOutbox.js';
import { deleteStoredUpload, readStoredUpload, storeLibraryObject } from '../lib/libraryMediaStore.js';
import { isOwnedUploadUrl, localKeyFromUrl } from '../lib/storage.js';
import { isPdf } from '../lib/policyDocuments.js';
import { auditAdminChange } from '../lib/adminAudit.js';
import { getFrontendUrl } from './payments.js';
import './digitisationOrders.js';
import { stripeForOrder } from '../lib/digitisationMerchants.js';
import { logger } from '../utils/logger.js';

// Support tickets (docs/plans/digitisation-service.md, slice 5c): customers
// (or guests, with a signed link) open a request, usually about an order;
// staff answer, change status/priority/assignee, add internal notes, refund
// part of an order or ask the lab to redo a transfer. Messages and field
// changes are append-only, so no case information is ever lost, and the
// customer is e-mailed on every reply or status change.

type Prisma = GraphQLContext['prisma'];
type Viewer = { kind: 'admin' | 'owner' | 'guest'; userId: string | null };

const badInput = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};
const notFound = (): never => {
  throw new GraphQLError('Request not found.', { extensions: { code: 'NOT_FOUND' } });
};
function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof TicketInputError) badInput(error.message);
    throw error;
  }
}

const MAX_TICKET_RECORDINGS = 20;

// The recordings a quality request is about: only the signed-in customer's
// own recordings of the order the request is linked to. Staff open them in
// the Library (admins can play private recordings) - nothing is shared or
// made public.
async function orderRecordingRefs(prisma: Prisma, input: unknown, order: any, user: { id: string; role: string } | null) {
  const wanted = Array.isArray(input) ? input : [];
  if (!wanted.length) return [];
  if (!user || !order || order.userId !== user.id) return badInput('Choose the order your recordings belong to.');
  const owner = user;
  if (wanted.length > MAX_TICKET_RECORDINGS) badInput(`Choose up to ${MAX_TICKET_RECORDINGS} recordings.`);
  const ids = [...new Set(wanted.map((entry: any) => String(entry?.itemId ?? '')))];
  const items = await (prisma as any).libraryItem.findMany({
    where: { id: { in: ids }, digitisationOrderId: order.id, uploadedById: owner.id, hiddenAt: null },
    select: { id: true, title: true },
  });
  if (items.length !== ids.length) badInput('One of the recordings does not belong to this order.');
  const titles = new Map<string, string>(items.map((item: any) => [item.id, item.title]));
  return ids.map((id) => {
    const entry: any = wanted.find((candidate: any) => String(candidate?.itemId) === id);
    return {
      itemId: id,
      title: titles.get(id) ?? '',
      at: guard(() => cleanText(entry?.at, 'Where in the recording', 40, false)) || null,
      note: guard(() => cleanText(entry?.note, 'The note on a recording', 300, false)) || null,
    };
  });
}

function recordingLines(recordings: Array<{ title: string; at: string | null; note: string | null }>): string {
  if (!recordings.length) return '';
  return `\n\nRecordings:\n${recordings.map((ref) => `- ${ref.title}${ref.at ? ` at ${ref.at}` : ''}${ref.note ? `: ${ref.note}` : ''}`).join('\n')}`;
}

const TICKET_INCLUDE = {
  user: { select: { id: true, email: true, profile: { select: { displayName: true, notificationEmail: true } } } },
  order: { include: { events: true } },
  messages: true,
  events: true,
} as const;

async function nameMap(prisma: Prisma, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))] as string[];
  if (!unique.length) return new Map();
  const users = await prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, email: true, profile: { select: { displayName: true } } } });
  return new Map(users.map((user: any) => [user.id, user.profile?.displayName ?? user.email]));
}

// Who may open this ticket: admins, its owner, a signed-in user whose
// e-mail matches a guest ticket (it is then attached to their account),
// or a guest with the key from our e-mail.
async function loadTicket(prisma: Prisma, number: string, user: GraphQLContext['user'], key?: string | null) {
  const ticket = await prisma.supportTicket.findUnique({ where: { number: String(number) }, include: TICKET_INCLUDE });
  if (!ticket) return notFound();
  if (user?.role === 'ADMIN') return { ticket, viewer: { kind: 'admin', userId: user.id } as Viewer };
  if (user && ticket.userId === user.id) return { ticket, viewer: { kind: 'owner', userId: user.id } as Viewer };
  if (!ticket.userId && verifyGuestTicketKey(ticket.id, key)) {
    if (user) {
      const account = await prisma.user.findUnique({ where: { id: user.id }, select: { email: true } });
      if (account?.email && account.email.toLowerCase() === ticket.guestEmail?.toLowerCase()) {
        await prisma.supportTicket.update({ where: { id: ticket.id }, data: { userId: user.id } });
        const claimed = await prisma.supportTicket.findUniqueOrThrow({ where: { id: ticket.id }, include: TICKET_INCLUDE });
        return { ticket: claimed, viewer: { kind: 'owner', userId: user.id } as Viewer };
      }
    }
    return { ticket, viewer: { kind: 'guest', userId: null } as Viewer };
  }
  return notFound();
}

function canCustomerReply(ticket: { status: string; resolvedAt: Date | null }, now = new Date()) {
  if (ticket.status === 'CLOSED') return false;
  if (ticket.status === 'RESOLVED' && ticket.resolvedAt) return now.getTime() - ticket.resolvedAt.getTime() <= REOPEN_DAYS * DAY_MS;
  return true;
}

async function presentTicket(prisma: Prisma, ticket: any, viewer: Viewer) {
  const isAdmin = viewer.kind === 'admin';
  const names = await nameMap(prisma, [...ticket.messages.map((m: any) => m.authorId), ...(ticket.events ?? []).map((e: any) => e.actorId), ticket.assigneeId]);
  const customerName = ticket.user?.profile?.displayName ?? ticket.guestName ?? ticket.user?.email ?? ticket.guestEmail ?? 'Customer';
  const authorName = (message: any) =>
    message.authorType === 'CUSTOMER' ? customerName : message.authorType === 'SYSTEM' ? 'mymusic.coach' : isAdmin ? names.get(message.authorId) ?? 'Staff' : 'mymusic.coach support';
  const order = ticket.order;
  return {
    id: ticket.id,
    number: ticket.number,
    type: ticket.type,
    typeLabel: TICKET_TYPES.find((entry) => entry.type === ticket.type)?.label ?? ticket.type,
    subject: ticket.subject,
    status: ticket.status,
    statusLabel: STATUS_LABELS[ticket.status as TicketStatus] ?? ticket.status,
    priority: ticket.priority,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    resolvedAt: ticket.resolvedAt,
    closedAt: ticket.closedAt,
    canReply: canCustomerReply(ticket),
    canResolve: !['RESOLVED', 'CLOSED'].includes(ticket.status),
    guestKey: viewer.kind === 'guest' || (isAdmin && !ticket.userId) ? guestTicketKey(ticket.id) : null,
    // Staff-only fields
    overdue: isAdmin ? isOverdue(ticket) : null,
    firstResponseDueAt: isAdmin ? ticket.firstResponseDueAt : null,
    firstResponseAt: isAdmin ? ticket.firstResponseAt : null,
    assignee: isAdmin && ticket.assigneeId ? { id: ticket.assigneeId, name: names.get(ticket.assigneeId) ?? 'Staff' } : null,
    resolutionCode: ticket.resolutionCode,
    carrierClaimReference: isAdmin ? ticket.carrierClaimReference : null,
    customer: isAdmin ? { name: customerName, email: ticket.user?.email ?? ticket.guestEmail, guest: !ticket.userId } : null,
    order: order
      ? {
          number: order.number,
          status: order.status,
          statusLabel: ORDER_STATUS_LABELS[order.status as OrderStatus] ?? order.status,
          currency: order.currency,
          totalCents: order.totalCents,
          refundedCents: order.refundedCents,
          // The full timeline for staff, the customer-visible part otherwise.
          events: order.events
            .filter((event: any) => isAdmin || event.customerVisible)
            .sort((a: any, b: any) => a.createdAt.getTime() - b.createdAt.getTime())
            .map((event: any) => ({ id: event.id, type: event.type, message: event.message, customerVisible: event.customerVisible, createdAt: event.createdAt })),
        }
      : null,
    messages: ticket.messages
      .filter((message: any) => isAdmin || !message.internal)
      .sort((a: any, b: any) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((message: any) => ({
        id: message.id,
        authorType: message.authorType,
        authorName: authorName(message),
        body: message.body,
        internal: message.internal,
        createdAt: message.createdAt,
        recordings: (Array.isArray(message.recordings) ? message.recordings : []).map((ref: any) => ({
          itemId: ref.itemId,
          title: ref.title,
          at: ref.at ?? null,
          note: ref.note ?? null,
        })),
        attachments: (Array.isArray(message.attachments) ? message.attachments : []).map((file: any, index: number) => ({
          name: file.name,
          contentType: file.contentType,
          size: file.size,
          url: attachmentUrl(message.id, index),
        })),
      })),
    events: isAdmin
      ? (ticket.events ?? [])
          .sort((a: any, b: any) => a.createdAt.getTime() - b.createdAt.getTime())
          .map((event: any) => ({
            id: event.id,
            field: event.field,
            before: event.before,
            after: event.after,
            createdAt: event.createdAt,
            actor: event.actorType === 'SYSTEM' ? 'system' : event.actorType === 'CUSTOMER' ? customerName : names.get(event.actorId) ?? 'staff',
          }))
      : [],
  };
}

export async function storeAttachments(prisma: Prisma, files: any[] | null | undefined, userId: string | null) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return [];
  if (!userId) badInput('Please sign in to attach files.');
  if (list.length > MAX_ATTACHMENTS) badInput(`At most ${MAX_ATTACHMENTS} files per message.`);
  const stored = [];
  for (const [index, file] of list.entries()) {
    const fileUrl = String(file?.fileUrl ?? '');
    const key = localKeyFromUrl(fileUrl);
    if (!key || !isOwnedUploadUrl(fileUrl, 'SUPPORT_ATTACHMENT', userId!)) badInput('Each file must come from requestUploadUrl(purpose: SUPPORT_ATTACHMENT).');
    const { bytes, contentType } = await readStoredUpload(key!, MAX_ATTACHMENT_BYTES).catch((error: Error) =>
      badInput(/too large/.test(error.message) ? `File ${index + 1} is larger than 20 MB.` : `File ${index + 1} was not uploaded completely - please try again.`),
    );
    const type = contentType.toLowerCase();
    if (!ATTACHMENT_TYPES.includes(type) || (type === 'application/pdf' && !isPdf(bytes))) badInput(`File ${index + 1}: only photos (JPEG, PNG, WebP, HEIC) and PDFs.`);
    const sha256 = await storeLibraryObject(prisma as any, bytes, type);
    await deleteStoredUpload(key!).catch((error) => logger.warn({ error, key }, 'Uploaded support attachment not removed'));
    stored.push({ name: String(file?.name ?? `file-${index + 1}`).replace(/[^\w .()-]/g, '_').slice(-120), sha256, contentType: type, size: bytes.length });
  }
  return stored;
}

async function addEvents(tx: any, ticketId: string, actorType: string, actorId: string | null, changes: Array<[string, unknown, unknown]>) {
  const rows = changes
    .filter(([, before, after]) => String(before ?? '') !== String(after ?? ''))
    .map(([field, before, after]) => ({ ticketId, actorType, actorId, field, before: before == null ? null : String(before), after: after == null ? null : String(after) }));
  if (rows.length) await tx.ticketEvent.createMany({ data: rows });
  return rows.length;
}

const reload = (prisma: Prisma, id: string) => prisma.supportTicket.findUniqueOrThrow({ where: { id }, include: TICKET_INCLUDE });

export const supportResolvers = {
  Query: {
    supportTicketTypes() {
      return TICKET_TYPES;
    },

    // The signed-in customer's requests, including guest requests made
    // with the same e-mail (attached to the account on first listing).
    async mySupportTickets(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const account = await prisma.user.findUnique({ where: { id: user.id }, select: { email: true } });
      if (account?.email) {
        await prisma.supportTicket.updateMany({ where: { userId: null, guestEmail: { equals: account.email, mode: 'insensitive' } }, data: { userId: user.id } });
      }
      const tickets = await prisma.supportTicket.findMany({ where: { userId: user.id }, orderBy: { updatedAt: 'desc' }, include: TICKET_INCLUDE, take: 100 });
      return Promise.all(tickets.map((ticket: any) => presentTicket(prisma, ticket, { kind: 'owner', userId: user.id })));
    },

    async supportTicket(_: unknown, { number, key }: { number: string; key?: string }, { prisma, user }: GraphQLContext) {
      const { ticket, viewer } = await loadTicket(prisma, number, user, key);
      return presentTicket(prisma, ticket, viewer);
    },

    async adminSupportTickets(_: unknown, { filter, limit = 200 }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const where: any = {};
      if (filter?.status === 'ACTIVE') where.status = { notIn: ['RESOLVED', 'CLOSED'] };
      else if (filter?.status) where.status = filter.status;
      if (filter?.type) where.type = filter.type;
      if (filter?.priority) where.priority = filter.priority;
      if (filter?.assigneeId === 'UNASSIGNED') where.assigneeId = null;
      else if (filter?.assigneeId) where.assigneeId = filter.assigneeId;
      if (filter?.overdueOnly) Object.assign(where, { firstResponseAt: null, firstResponseDueAt: { lt: new Date() }, status: { notIn: ['RESOLVED', 'CLOSED'] } });
      if (filter?.search) {
        const q = String(filter.search).trim();
        where.OR = [
          { number: { contains: q, mode: 'insensitive' } },
          { subject: { contains: q, mode: 'insensitive' } },
          { guestEmail: { contains: q, mode: 'insensitive' } },
          { user: { email: { contains: q, mode: 'insensitive' } } },
          { order: { number: { contains: q, mode: 'insensitive' } } },
        ];
      }
      const tickets = await prisma.supportTicket.findMany({ where, orderBy: [{ updatedAt: 'desc' }], take: Math.min(Math.max(Math.trunc(limit) || 200, 1), 500), include: TICKET_INCLUDE });
      const rank: Record<string, number> = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 };
      const presented = await Promise.all(tickets.map((ticket: any) => presentTicket(prisma, ticket, { kind: 'admin', userId: user!.id })));
      // Overdue first, then by priority, then most recently updated.
      return presented.sort((a: any, b: any) => Number(b.overdue) - Number(a.overdue) || rank[a.priority] - rank[b.priority]);
    },

    async supportQueueCounts(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const active = { status: { notIn: ['RESOLVED', 'CLOSED'] } };
      const [open, unassigned, overdue, waitingForUs] = await Promise.all([
        prisma.supportTicket.count({ where: active }),
        prisma.supportTicket.count({ where: { ...active, assigneeId: null } }),
        prisma.supportTicket.count({ where: { ...active, firstResponseAt: null, firstResponseDueAt: { lt: new Date() } } }),
        prisma.supportTicket.count({ where: { status: { in: ['NEW', 'OPEN'] } } }),
      ]);
      return { open, unassigned, overdue, waitingForUs };
    },

    async supportSettings(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const rows = await prisma.adminSetting.findMany({ where: { key: { in: ['support.cannedReplies', STAFF_EMAIL_SETTING] } } });
      let cannedReplies: any[] = [];
      try {
        cannedReplies = JSON.parse(rows.find((row: any) => row.key === 'support.cannedReplies')?.value ?? '[]');
      } catch {
        cannedReplies = [];
      }
      const staff = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true, email: true, profile: { select: { displayName: true } } } });
      return {
        staffEmail: rows.find((row: any) => row.key === STAFF_EMAIL_SETTING)?.value ?? '',
        cannedReplies,
        staff: staff.map((member: any) => ({ id: member.id, name: member.profile?.displayName ?? member.email })),
        resolutionCodes: RESOLUTION_CODES,
      };
    },
  },

  Mutation: {
    async createSupportTicket(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      const type = String(input?.type ?? '');
      if (!isTicketType(type)) badInput('Choose what your request is about.');
      const subject = guard(() => cleanText(input?.subject, 'The subject', 200).replace(/\s+/g, ' '));
      const body = guard(() => cleanText(input?.body, 'Your message', MAX_BODY));

      let guestEmail: string | null = null;
      let guestName: string | null = null;
      let account: { email: string | null } | null = null;
      if (user) {
        account = await prisma.user.findUnique({ where: { id: user.id }, select: { email: true } });
      } else {
        guestEmail = String(input?.guestEmail ?? '').trim().toLowerCase();
        if (!isValidEmail(guestEmail)) badInput('Enter your e-mail address so we can answer you.');
        guestName = guard(() => cleanText(input?.guestName, 'Your name', 100, false)) || null;
        const recent = await prisma.supportTicket.count({ where: { guestEmail, createdAt: { gt: new Date(Date.now() - DAY_MS) } } });
        if (recent >= MAX_GUEST_TICKETS_PER_DAY) badInput('You have opened several requests today - please sign in or wait for our answer.');
      }

      let order: any = null;
      if (input?.orderNumber) {
        order = await prisma.digitisationOrder.findUnique({ where: { number: String(input.orderNumber).trim().toUpperCase() }, include: { user: { select: { email: true } } } });
        const allowed = order && (user ? order.userId === user.id || user.role === 'ADMIN' : order.user?.email?.toLowerCase() === guestEmail);
        if (!allowed) badInput('We could not find that order for you - check the number (MMC-D-…).');
      }
      const attachments = await storeAttachments(prisma, input?.attachments, user?.id ?? null);
      const recordings = await orderRecordingRefs(prisma, input?.recordings, order, user);

      const now = new Date();
      const created = await prisma.$transaction(async (tx: any) => {
        const [{ nextval }] = await tx.$queryRaw`SELECT nextval('"SupportTicket_number_seq"')::int AS nextval`;
        const ticket = await tx.supportTicket.create({
          data: {
            number: formatTicketNumber(now.getUTCFullYear(), Number(nextval)),
            userId: user?.id ?? null,
            guestEmail,
            guestName,
            type,
            subject,
            orderId: order?.id ?? null,
            priority: type === 'DELIVERY' && order ? 'HIGH' : 'NORMAL',
            firstResponseDueAt: firstResponseDue(now),
            lastCustomerMessageAt: now,
            messages: { create: [{ authorType: 'CUSTOMER', authorId: user?.id ?? null, body, attachments, recordings }] },
            events: { create: [{ actorType: 'CUSTOMER', actorId: user?.id ?? null, field: 'created', after: type }] },
          },
          include: TICKET_INCLUDE,
        });
        if (order) {
          await tx.orderEvent.create({
            data: { orderId: order.id, type: 'SUPPORT_OPENED', message: `Support request ${ticket.number} opened: ${subject}`, actorId: user?.id ?? null, data: { ticket: ticket.number } },
          });
        }
        const frontendUrl = getFrontendUrl();
        await queueCustomerTicketMail(tx, ticket, frontendUrl, { note: 'We have received your request and will answer within one working day.' });
        await queueStaffTicketMail(tx, ticket, `New support request${order ? ` about ${order.number}` : ''}`, frontendUrl, `${body}${recordingLines(recordings)}`);
        return ticket;
      });
      return { number: created.number, key: created.userId ? null : guestTicketKey(created.id) };
    },

    async replySupportTicket(_: unknown, { number, key, body, attachments }: any, { prisma, user }: GraphQLContext) {
      const { ticket, viewer } = await loadTicket(prisma, number, user, key);
      if (viewer.kind === 'admin' && ticket.userId !== user?.id) badInput('Staff reply with staffReplySupportTicket.');
      const text = guard(() => cleanText(body, 'Your message', MAX_BODY));
      const next = guard(() => statusAfterCustomerReply(ticket));
      const files = await storeAttachments(prisma, attachments, viewer.userId);
      const now = new Date();
      await prisma.$transaction(async (tx: any) => {
        await tx.ticketMessage.create({ data: { ticketId: ticket.id, authorType: 'CUSTOMER', authorId: viewer.userId, body: text, attachments: files } });
        await tx.supportTicket.update({
          where: { id: ticket.id },
          data: { status: next, lastCustomerMessageAt: now, ...(next !== ticket.status ? statusTimestamps(next, now) : {}), ...(next === 'OPEN' && ticket.status === 'RESOLVED' ? { resolutionCode: null } : {}) },
        });
        await addEvents(tx, ticket.id, 'CUSTOMER', viewer.userId, [['status', ticket.status, next]]);
        await queueStaffTicketMail(tx, ticket, ticket.status === 'RESOLVED' ? 'Customer reopened a request' : 'Customer replied', getFrontendUrl(), text);
      });
      return presentTicket(prisma, await reload(prisma, ticket.id), viewer);
    },

    async resolveMySupportTicket(_: unknown, { number, key }: any, { prisma, user }: GraphQLContext) {
      const { ticket, viewer } = await loadTicket(prisma, number, user, key);
      if (['RESOLVED', 'CLOSED'].includes(ticket.status)) return presentTicket(prisma, ticket, viewer);
      const now = new Date();
      await prisma.$transaction(async (tx: any) => {
        await tx.supportTicket.update({ where: { id: ticket.id }, data: { status: 'RESOLVED', ...statusTimestamps('RESOLVED', now) } });
        await tx.ticketMessage.create({ data: { ticketId: ticket.id, authorType: 'SYSTEM', body: 'The customer marked this request as solved.' } });
        await addEvents(tx, ticket.id, viewer.kind === 'admin' ? 'STAFF' : 'CUSTOMER', viewer.userId, [['status', ticket.status, 'RESOLVED']]);
      });
      return presentTicket(prisma, await reload(prisma, ticket.id), viewer);
    },

    async staffReplySupportTicket(_: unknown, { number, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const { ticket, viewer } = await loadTicket(prisma, number, user);
      const text = guard(() => cleanText(input?.body, 'The reply', MAX_BODY));
      const internal = input?.internal === true;
      const files = await storeAttachments(prisma, input?.attachments, user!.id);
      const requested = input?.status ? guard(() => checkStaffStatus(input.status)) : null;
      // A public reply to a new ticket opens it; a reply never changes a
      // status the admin did not ask to change otherwise.
      const next: string = requested ?? (!internal && ticket.status === 'NEW' ? 'OPEN' : ticket.status);
      const now = new Date();
      await prisma.$transaction(async (tx: any) => {
        await tx.ticketMessage.create({ data: { ticketId: ticket.id, authorType: 'STAFF', authorId: user!.id, body: text, attachments: files, internal } });
        await tx.supportTicket.update({
          where: { id: ticket.id },
          data: {
            status: next,
            ...(next !== ticket.status ? statusTimestamps(next as TicketStatus, now) : {}),
            ...(!internal ? { lastStaffMessageAt: now, ...(ticket.firstResponseAt ? {} : { firstResponseAt: now }) } : {}),
            ...(input?.resolutionCode ? { resolutionCode: String(input.resolutionCode) } : {}),
            ...(!ticket.assigneeId ? { assigneeId: user!.id } : {}),
          },
        });
        await addEvents(tx, ticket.id, 'STAFF', user!.id, [
          ['status', ticket.status, next],
          ...(!ticket.assigneeId ? ([['assignee', null, user!.id]] as Array<[string, unknown, unknown]>) : []),
          ...(input?.resolutionCode ? ([['resolutionCode', ticket.resolutionCode, input.resolutionCode]] as Array<[string, unknown, unknown]>) : []),
          ...(internal ? ([['internalNote', null, 'added']] as Array<[string, unknown, unknown]>) : []),
        ]);
        if (!internal) await queueCustomerTicketMail(tx, { ...ticket, status: next }, getFrontendUrl(), { message: text });
      });
      return presentTicket(prisma, await reload(prisma, ticket.id), viewer);
    },

    async updateSupportTicket(_: unknown, { number, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const { ticket, viewer } = await loadTicket(prisma, number, user);
      const data: any = {};
      const changes: Array<[string, unknown, unknown]> = [];
      if (input?.status && input.status !== ticket.status) {
        const next = guard(() => checkStaffStatus(input.status));
        Object.assign(data, { status: next }, statusTimestamps(next));
        changes.push(['status', ticket.status, next]);
      }
      if (input?.priority && input.priority !== ticket.priority) {
        if (!PRIORITIES.includes(input.priority)) badInput('Unknown priority.');
        data.priority = input.priority;
        changes.push(['priority', ticket.priority, input.priority]);
      }
      if (input?.type && input.type !== ticket.type) {
        if (!isTicketType(input.type)) badInput('Unknown type.');
        data.type = input.type;
        changes.push(['type', ticket.type, input.type]);
      }
      if (input?.assigneeId !== undefined && (input.assigneeId || null) !== ticket.assigneeId) {
        if (input.assigneeId) {
          const assignee = await prisma.user.findUnique({ where: { id: input.assigneeId }, select: { role: true } });
          if (assignee?.role !== 'ADMIN') badInput('Assign the request to an admin.');
        }
        data.assigneeId = input.assigneeId || null;
        changes.push(['assignee', ticket.assigneeId, data.assigneeId]);
      }
      if (input?.resolutionCode !== undefined && (input.resolutionCode || null) !== ticket.resolutionCode) {
        if (input.resolutionCode && !RESOLUTION_CODES.some((entry) => entry.code === input.resolutionCode)) badInput('Unknown resolution.');
        data.resolutionCode = input.resolutionCode || null;
        changes.push(['resolutionCode', ticket.resolutionCode, data.resolutionCode]);
      }
      if (input?.carrierClaimReference !== undefined) {
        const reference = String(input.carrierClaimReference ?? '').trim().slice(0, 100) || null;
        if (reference !== ticket.carrierClaimReference) {
          data.carrierClaimReference = reference;
          changes.push(['carrierClaimReference', ticket.carrierClaimReference, reference]);
        }
      }
      if (!changes.length) return presentTicket(prisma, ticket, viewer);
      await prisma.$transaction(async (tx: any) => {
        await tx.supportTicket.update({ where: { id: ticket.id }, data });
        await addEvents(tx, ticket.id, 'STAFF', user!.id, changes);
        if (data.status) {
          await tx.ticketMessage.create({ data: { ticketId: ticket.id, authorType: 'SYSTEM', body: `Status: ${STATUS_LABELS[data.status as TicketStatus]}.` } });
          await queueCustomerTicketMail(tx, { ...ticket, status: data.status }, getFrontendUrl());
        }
      });
      return presentTicket(prisma, await reload(prisma, ticket.id), viewer);
    },

    // Refund part (or the rest) of the linked order through Stripe.
    async supportRefund(_: unknown, { number, amountCents, note }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const { ticket, viewer } = await loadTicket(prisma, number, user);
      const order = ticket.orderId ? await prisma.digitisationOrder.findUnique({ where: { id: ticket.orderId }, include: { checkoutOrder: true } }) : null;
      if (!order) badInput('This request is not linked to an order.');
      if (!order!.checkoutOrder?.stripePaymentIntentId || !order!.paidAt) badInput('The order has no card payment to refund.');
      const amount = Math.trunc(Number(amountCents));
      const remaining = order!.totalCents - order!.refundedCents;
      if (!Number.isInteger(amount) || amount <= 0) badInput('Enter the amount to refund.');
      if (amount > remaining) badInput(`At most ${(remaining / 100).toFixed(2)} ${order!.currency} can still be refunded.`);
      const reason = String(note ?? '').trim().slice(0, 500);
      // Claim the amount first, so two clicks can never refund twice.
      const claimed = await prisma.digitisationOrder.updateMany({
        where: { id: order!.id, refundedCents: order!.refundedCents },
        data: { refundedCents: { increment: amount } },
      });
      if (claimed.count === 0) badInput('The order changed meanwhile - please reload.');
      try {
        // The account and mode that took the payment (LLC or Apollon; test or live).
        await stripeForOrder(order!).refunds.create(
          { payment_intent: order!.checkoutOrder!.stripePaymentIntentId!, amount },
          { idempotencyKey: `support-refund-${order!.id}-${order!.refundedCents}-${amount}` },
        );
      } catch (error) {
        await prisma.digitisationOrder.update({ where: { id: order!.id }, data: { refundedCents: { decrement: amount } } });
        logger.error({ error, order: order!.number }, 'Support refund failed');
        throw new GraphQLError('Stripe refused the refund - nothing was refunded.', { extensions: { code: 'CONFLICT' } });
      }
      const full = amount === remaining;
      const money = `${(amount / 100).toFixed(2)} ${order!.currency}`;
      await prisma.$transaction(async (tx: any) => {
        if (full) {
          await tx.digitisationOrder.update({ where: { id: order!.id }, data: { status: 'REFUNDED', refundedAt: new Date() } });
          await tx.checkoutOrder.update({ where: { id: order!.checkoutOrderId! }, data: { status: 'REFUNDED', refundedAt: new Date() } });
        } else {
          await tx.checkoutOrder.update({ where: { id: order!.checkoutOrderId! }, data: { status: 'PARTIALLY_REFUNDED' } });
        }
        await tx.orderEvent.create({
          data: { orderId: order!.id, type: full ? 'REFUNDED' : 'PARTIAL_REFUND', message: `Refund of ${money} to your card (request ${ticket.number}).`, actorId: user!.id, data: { amountCents: amount, reason } },
        });
        await tx.ticketMessage.create({ data: { ticketId: ticket.id, authorType: 'SYSTEM', body: `Refunded ${money} to the card${reason ? `: ${reason}` : '.'}` } });
        await addEvents(tx, ticket.id, 'STAFF', user!.id, [['refund', null, money]]);
        await queueCustomerTicketMail(tx, ticket, getFrontendUrl(), { note: `We have refunded ${money} to your card. It usually appears within 5-10 days.` });
      });
      return presentTicket(prisma, await reload(prisma, ticket.id), viewer);
    },

    // Ask the lab to redo a transfer: an internal order event the lab
    // workflow (slice 5) shows as a task; the ticket waits for the lab.
    async supportRequestRedo(_: unknown, { number, note }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const { ticket, viewer } = await loadTicket(prisma, number, user);
      if (!ticket.orderId) badInput('This request is not linked to an order.');
      const text = guard(() => cleanText(note, 'What should be redone', 2000));
      await prisma.$transaction(async (tx: any) => {
        await tx.orderEvent.create({ data: { orderId: ticket.orderId, type: 'REDO_REQUESTED', customerVisible: false, message: `Redo requested from ${ticket.number}: ${text}`, actorId: user!.id } });
        await tx.orderEvent.create({ data: { orderId: ticket.orderId, type: 'REDO_PLANNED', message: 'We will redo part of your transfer.', actorId: user!.id } });
        await tx.supportTicket.update({ where: { id: ticket.id }, data: { status: 'WAITING_LAB', ...statusTimestamps('WAITING_LAB') } });
        await tx.ticketMessage.create({ data: { ticketId: ticket.id, authorType: 'STAFF', authorId: user!.id, body: `Redo requested from the lab: ${text}`, internal: true } });
        await addEvents(tx, ticket.id, 'STAFF', user!.id, [['status', ticket.status, 'WAITING_LAB'], ['redo', null, 'requested']]);
        await queueCustomerTicketMail(tx, { ...ticket, status: 'WAITING_LAB' }, getFrontendUrl(), { note: 'We have asked our studio to redo the transfer. We will let you know when it is ready.' });
      });
      return presentTicket(prisma, await reload(prisma, ticket.id), viewer);
    },

    async saveSupportSettings(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const replies = (Array.isArray(input?.cannedReplies) ? input.cannedReplies : [])
        .map((reply: any) => ({ title: String(reply?.title ?? '').trim().slice(0, 80), body: String(reply?.body ?? '').trim().slice(0, 4000) }))
        .filter((reply: any) => reply.title && reply.body)
        .slice(0, 50);
      const staffEmail = String(input?.staffEmail ?? '').trim();
      const bad = staffEmail.split(/[,\s]+/).filter(Boolean).filter((address) => !isValidEmail(address));
      if (bad.length) badInput(`Not an e-mail address: ${bad.join(', ')}.`);
      const before = await prisma.adminSetting.findMany({ where: { key: { in: ['support.cannedReplies', STAFF_EMAIL_SETTING] } } });
      await prisma.$transaction([
        prisma.adminSetting.upsert({ where: { key: 'support.cannedReplies' }, create: { key: 'support.cannedReplies', value: JSON.stringify(replies) }, update: { value: JSON.stringify(replies) } }),
        prisma.adminSetting.upsert({ where: { key: STAFF_EMAIL_SETTING }, create: { key: STAFF_EMAIL_SETTING, value: staffEmail }, update: { value: staffEmail } }),
      ]);
      await auditAdminChange(prisma, user!.id, {
        area: 'support.settings',
        action: 'update',
        before: Object.fromEntries(before.map((row: any) => [row.key, row.value])),
        after: { 'support.cannedReplies': `${replies.length} replies`, [STAFF_EMAIL_SETTING]: staffEmail },
      });
      return supportResolvers.Query.supportSettings(_, {}, { prisma, user } as GraphQLContext);
    },
  },
};
