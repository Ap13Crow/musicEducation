import { GraphQLError } from 'graphql';
import type { PrismaClient } from '@my-music-coach/database';
import { freeUnusedObjects, itemObjectHashes } from './recordingStorage.js';
import { LIBRARY_MAIL_USER_SELECT, queueDeletionMail } from './libraryMail.js';
import { logger } from '../utils/logger.js';

// Deleting your own recording (the owner, any role: teacher uploads and
// digitised records alike), with 30 days to change your mind:
//  - deleteMyRecording sets deleteAfter = now + 30 days and e-mails the
//    owner the date. A pending request to publish is withdrawn. Until then
//    the recording is in "Deleted recordings" and can be restored; a
//    private one keeps its files (and its space) until then.
//  - When the date has passed, purgeDueRecordings deletes a private
//    recording for good, its files included (when nothing else uses them).
//    A published recording stays in the Library - it was granted to
//    mymusic.coach - and only leaves the owner's account (ownerRemovedAt).
// The web asks twice before calling deleteMyRecording.

export const DELETION_GRACE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

type User = { id: string; role: string };

function notFound(): never {
  throw new GraphQLError('Recording not found.', { extensions: { code: 'NOT_FOUND' } });
}

async function ownRecording(prisma: any, user: User, id: string) {
  const item = await prisma.libraryItem.findUnique({ where: { id } });
  if (!item || item.source !== 'UPLOAD' || item.uploadedById !== user.id || item.ownerRemovedAt) notFound();
  return item;
}

export async function scheduleRecordingDeletion(prisma: PrismaClient, user: User, id: string, now = new Date()) {
  const item = await ownRecording(prisma, user, id);
  if (item.deleteAfter) return item;
  const deleteAfter = new Date(now.getTime() + DELETION_GRACE_DAYS * DAY_MS);
  const updated = await prisma.$transaction(async (tx: any) => {
    if (item.visibility === 'RELEASE_PENDING') {
      await tx.libraryReleaseRequest.updateMany({ where: { itemId: id, status: 'PENDING' }, data: { status: 'WITHDRAWN', decidedAt: now } });
    }
    const saved = await tx.libraryItem.update({
      where: { id },
      data: { deletionRequestedAt: now, deleteAfter, ...(item.visibility === 'RELEASE_PENDING' ? { visibility: 'PRIVATE' } : {}) },
    });
    const owner = await tx.user.findUnique({ where: { id: user.id }, select: LIBRARY_MAIL_USER_SELECT });
    await queueDeletionMail(tx, { user: owner, role: user.role, title: item.title, deleteAfter, published: item.visibility === 'PUBLIC' });
    return saved;
  });
  logger.info({ itemId: id, userId: user.id, deleteAfter, published: item.visibility === 'PUBLIC' }, 'Recording deletion scheduled');
  return updated;
}

export async function restoreRecording(prisma: PrismaClient, user: User, id: string) {
  const item = await ownRecording(prisma, user, id);
  if (!item.deleteAfter) return item;
  return (prisma as any).libraryItem.update({ where: { id }, data: { deletionRequestedAt: null, deleteAfter: null } });
}

// The owner's recordings waiting to be deleted, soonest first.
export async function deletedRecordings(prisma: PrismaClient, user: User) {
  return (prisma as any).libraryItem.findMany({
    where: { source: 'UPLOAD', uploadedById: user.id, ownerRemovedAt: null, deleteAfter: { not: null } },
    orderBy: { deleteAfter: 'asc' },
    take: 500,
  });
}

export async function purgeDueRecordings(prisma: PrismaClient, now = new Date()): Promise<{ deleted: number; removedFromAccount: number }> {
  const db = prisma as any;
  const due = await db.libraryItem.findMany({
    where: { deleteAfter: { lte: now } },
    select: { id: true, visibility: true, uploadedById: true },
    orderBy: { deleteAfter: 'asc' },
    take: 200,
  });
  let deleted = 0;
  let removedFromAccount = 0;
  for (const item of due) {
    try {
      if (item.visibility === 'PUBLIC') {
        const { count } = await db.libraryItem.updateMany({ where: { id: item.id, deleteAfter: { lte: now } }, data: { ownerRemovedAt: now, deleteAfter: null } });
        removedFromAccount += count;
        continue;
      }
      const hashes = await itemObjectHashes(prisma, item.id);
      // Only if it was not restored in the meantime.
      const { count } = await db.libraryItem.deleteMany({ where: { id: item.id, deleteAfter: { lte: now } } });
      if (count) {
        deleted += 1;
        await freeUnusedObjects(prisma, hashes);
      }
    } catch (error) {
      logger.warn({ error, itemId: item.id }, 'Deleting a recording failed; trying again later');
    }
  }
  if (deleted || removedFromAccount) logger.info({ deleted, removedFromAccount }, 'Deleted recordings purged');
  return { deleted, removedFromAccount };
}

// Hourly, in the API (it holds the media store credentials).
export function scheduleRecordingPurge(prisma: PrismaClient): void {
  const tick = () => void purgeDueRecordings(prisma).catch((error) => logger.warn({ error }, 'Recording purge skipped'));
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 60 * 60 * 1000).unref();
}
