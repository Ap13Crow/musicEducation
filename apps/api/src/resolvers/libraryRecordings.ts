import { GraphQLError } from 'graphql';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  RIGHTS_GRANT,
  canDeleteUpload,
  canUseInTeaching,
  createLibraryRecording,
  deleteLibraryRecording,
  teachingRecordings,
  updateLibraryRecording,
} from '../lib/libraryRecordings.js';
import type { GraphQLContext } from '../types.js';
import { isPrivateItem } from '../lib/libraryVisibility.js';
import { GB, itemBytes, largestPrivateRecordings, storageAccount, storageOverview } from '../lib/recordingStorage.js';
import { auditAdminChange } from '../lib/adminAudit.js';

// Recordings uploaded by teachers and admins (lib/libraryRecordings.ts), and
// recordings presented on platform events. Same rule as for lessons
// (canUseInTeaching): an admin may use every recording; a teacher the open
// Library and, of the uploaded recordings, only their own.

const MAX_RECORDINGS_PER_EVENT = 12;

function notFound(message: string): never {
  throw new GraphQLError(message, { extensions: { code: 'NOT_FOUND' } });
}

async function loadEditableEvent(prisma: any, user: { id: string; role: string }, eventId: string) {
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, publisherId: true } });
  if (!event) notFound('Event not found.');
  if (user.role !== 'ADMIN' && event.publisherId !== user.id) {
    throw new GraphQLError('Access denied.', { extensions: { code: 'FORBIDDEN' } });
  }
  return event;
}

const isOwnerOrAdmin = (user: GraphQLContext['user'], item: { uploadedById?: string | null }) =>
  Boolean(user && (user.role === 'ADMIN' || (item.uploadedById && item.uploadedById === user.id)));

export const libraryRecordingResolvers = {
  LibraryItem: {
    async uploadedBy(item: { uploadedById?: string | null }, _: unknown, { prisma }: GraphQLContext) {
      if (!item.uploadedById) return null;
      const user = await prisma.user.findUnique({
        where: { id: item.uploadedById },
        select: { id: true, email: true, profile: { select: { displayName: true } } },
      });
      if (!user) return null;
      // Never the email address - it is a public page.
      return { id: user.id, name: user.profile?.displayName || 'A mymusic.coach teacher' };
    },
    // A private item (e.g. digitised records) never goes into a lesson or event.
    canUseInTeaching: (item: { source: string; uploadedById?: string | null; visibility?: string | null }, _: unknown, { user }: GraphQLContext) =>
      !isPrivateItem(item) && canUseInTeaching(user, item),
    canEditRecording: (item: { source: string; uploadedById?: string | null }, _: unknown, { user }: GraphQLContext) =>
      item.source === 'UPLOAD' && isOwnerOrAdmin(user, item),
    // The uploader while it is private; admins always.
    canDeleteRecording: (item: { source: string; uploadedById?: string | null; visibility?: string | null; digitisationOrderId?: string | null }, _: unknown, { user }: GraphQLContext) =>
      canDeleteUpload(user, item),
    // Size of the recording's own files (uploader and admins only).
    async storageBytes(item: { id: string; source: string; uploadedById?: string | null }, _: unknown, { prisma, user }: GraphQLContext) {
      if (item.source !== 'UPLOAD' || !isOwnerOrAdmin(user, item)) return null;
      return (await itemBytes(prisma, [item.id])).get(item.id) ?? 0;
    },
    rightsGrant: (item: { rightsGrant?: string | null; uploadedById?: string | null }, _: unknown, { user }: GraphQLContext) =>
      isOwnerOrAdmin(user, item) ? item.rightsGrant ?? null : null,
    rightsGrantedAt: (item: { rightsGrantedAt?: Date | null; uploadedById?: string | null }, _: unknown, { user }: GraphQLContext) =>
      isOwnerOrAdmin(user, item) ? item.rightsGrantedAt ?? null : null,
  },

  Event: {
    async recordings(event: { id: string }, _: unknown, { prisma }: GraphQLContext) {
      return prisma.eventRecording.findMany({
        where: { eventId: event.id, item: { hiddenAt: null, visibility: 'PUBLIC' } },
        include: { item: true },
        orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
      });
    },
  },

  Query: {
    // The teacher's (or admin's) own recordings - never anybody else's, and
    // never the private recordings of a digitisation order (those are in
    // the customer's Library > My recordings, linked to the order).
    async myLibraryRecordings(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return prisma.libraryItem.findMany({
        where: { source: 'UPLOAD', uploadedById: user!.id, digitisationOrderId: null } as any,
        orderBy: { ingestedAt: 'desc' },
        take: 500,
      });
    },
    async teachingRecordings(_: unknown, { query, limit }: { query?: string | null; limit?: number | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return teachingRecordings(prisma, user!, query, limit ?? 20);
    },
    libraryRecordingRightsGrant: () => RIGHTS_GRANT,
    // The caller's recording space: used by private and pending uploads.
    async myRecordingStorage(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      const account = await storageAccount(prisma, user!);
      return {
        usedBytes: account.usedBytes,
        limitBytes: account.limitBytes,
        freeBytes: account.freeBytes,
        bonusBytes: account.bonusBytes,
        largest: await largestPrivateRecordings(prisma, user!.id),
      };
    },
    async adminRecordingStorage(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return storageOverview(prisma);
    },
  },

  Mutation: {
    // Extra space for one teacher, in GB (0 removes it), with a note.
    async setRecordingStorageBonus(_: unknown, { userId, gigabytes, note }: { userId: string; gigabytes: number; note?: string | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      if (!Number.isFinite(gigabytes) || gigabytes < 0 || gigabytes > 10_000) {
        throw new GraphQLError('Give the extra space in GB, between 0 and 10,000.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      const target = await prisma.user.findUnique({ where: { id: String(userId) }, select: { id: true } });
      if (!target) notFound('User not found.');
      const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 300) : null;
      const before = await (prisma as any).userStorageBonus.findUnique({ where: { userId: target!.id } });
      const bytes = BigInt(Math.round(gigabytes * GB));
      if (bytes === 0n) await (prisma as any).userStorageBonus.deleteMany({ where: { userId: target!.id } });
      else {
        await (prisma as any).userStorageBonus.upsert({
          where: { userId: target!.id },
          create: { userId: target!.id, bytes, note: cleanNote, setById: user!.id },
          update: { bytes, note: cleanNote, setById: user!.id },
        });
      }
      await auditAdminChange(prisma as any, user!.id, {
        area: 'recordings',
        action: 'set-storage-bonus',
        target: target!.id,
        before: before ? { gigabytes: Number(before.bytes) / GB, note: before.note } : null,
        after: { gigabytes, note: cleanNote },
      });
      return (await storageOverview(prisma)).find((row) => row.userId === target!.id) ?? null;
    },
    async createLibraryRecording(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return createLibraryRecording(prisma, user!, input);
    },
    async updateLibraryRecording(_: unknown, { id, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return updateLibraryRecording(prisma, user!, id, input);
    },
    async deleteLibraryRecording(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return deleteLibraryRecording(prisma, user!, id);
    },

    async addEventRecording(_: unknown, { eventId, itemId }: { eventId: string; itemId: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      requireRole(user, 'TEACHER', 'ADMIN');
      await loadEditableEvent(prisma, user, eventId);
      const item = await prisma.libraryItem.findUnique({
        where: { id: itemId },
        select: { id: true, source: true, uploadedById: true, isPublicDomainWork: true, category: true, hiddenAt: true, visibility: true },
      });
      if (!item || item.hiddenAt || isPrivateItem(item) || item.category !== 'AUDIO_RECORDING') notFound('Recording not found.');
      if (!canUseInTeaching(user, item)) {
        throw new GraphQLError('This recording is under another teacher’s copyright - you can listen to it and share its link, but not present it on your event.', { extensions: { code: 'FORBIDDEN' } });
      }
      const existing = await prisma.eventRecording.findUnique({ where: { eventId_itemId: { eventId, itemId } }, include: { item: true } });
      if (existing) return existing;
      const count = await prisma.eventRecording.count({ where: { eventId } });
      if (count >= MAX_RECORDINGS_PER_EVENT) {
        throw new GraphQLError(`An event can present at most ${MAX_RECORDINGS_PER_EVENT} recordings.`, { extensions: { code: 'BAD_USER_INPUT' } });
      }
      return prisma.eventRecording.create({ data: { eventId, itemId, order: count }, include: { item: true } });
    },

    async removeEventRecording(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      requireRole(user, 'TEACHER', 'ADMIN');
      const recording = await prisma.eventRecording.findUnique({ where: { id }, select: { eventId: true } });
      if (!recording) return true;
      await loadEditableEvent(prisma, user, recording.eventId);
      await prisma.eventRecording.delete({ where: { id } });
      return true;
    },
  },
};
