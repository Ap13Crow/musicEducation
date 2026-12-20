import type { PrismaClient } from '@my-music-coach/database';
import { currentStorageSubscription, storageSubscriptionActive } from './storagePlans.js';
import { formatBytes, freeUnusedObjects, itemObjectHashes, storageAccount } from './recordingStorage.js';
import { LIBRARY_MAIL_USER_SELECT, queueStorageGraceMail, queueStorageDeletedMail } from './libraryMail.js';
import { logger } from '../utils/logger.js';

// When a storage plan ends (cancelled, or ended by Stripe after failed
// payments) while the teacher stores more than the space left without it
// (docs/plans/teacher-recordings.md, decision 3):
//  - uploads are blocked at once (the limit drops; lib/recordingStorage.ts);
//  - a 10-day grace period starts, with 3 e-mails on day 0, 5 and 9, each
//    with the amount above the limit, the date and a link to My recordings,
//    where "Download all as .zip" is;
//  - deleting, publishing or buying a plan again ends it (buying resets the
//    row; the others bring usage back under the limit);
//  - on day 10 private recordings are deleted for good, newest first, until
//    usage fits: recordings already waiting for deletion first, recordings
//    used in lessons last, recordings waiting for publication after all
//    others. One last e-mail lists what was deleted.
// Hourly, in the API (it holds the media store credentials).

export const GRACE_DAYS = 10;
export const REMINDER_DAYS = [0, 5, 9];
const DAY_MS = 24 * 60 * 60 * 1000;

export type GraceStep = { kind: 'NONE' } | { kind: 'CLEAR' } | { kind: 'START' } | { kind: 'REMIND'; reminder: number } | { kind: 'DELETE' };

// Pure: what to do for one ended plan, given usage and the grace state.
export function graceStep(state: { overBytes: number; overQuotaSince: Date | null; graceReminders: number }, now: Date): GraceStep {
  if (state.overBytes <= 0) return state.overQuotaSince ? { kind: 'CLEAR' } : { kind: 'NONE' };
  if (!state.overQuotaSince) return { kind: 'START' };
  const days = Math.floor((now.getTime() - state.overQuotaSince.getTime()) / DAY_MS);
  if (days >= GRACE_DAYS) return { kind: 'DELETE' };
  const due = REMINDER_DAYS.filter((day) => day <= days).length;
  if (state.graceReminders < due) return { kind: 'REMIND', reminder: due };
  return { kind: 'NONE' };
}

export function graceDeadline(overQuotaSince: Date): Date {
  return new Date(overQuotaSince.getTime() + GRACE_DAYS * DAY_MS);
}

// Pure: which recordings to delete so usage fits, in order. A file shared
// by two recordings is freed only when both go.
export function pickForDeletion(
  candidates: Array<{ id: string; title: string; files: Array<{ sha256: string; size: number }> }>,
  counted: Map<string, number>,
  limitBytes: number,
): Array<{ id: string; title: string }> {
  const remainingUses = new Map<string, number>();
  for (const candidate of candidates) for (const file of candidate.files) remainingUses.set(file.sha256, (remainingUses.get(file.sha256) ?? 0) + 1);
  let used = [...counted.values()].reduce((sum, size) => sum + size, 0);
  const picked: Array<{ id: string; title: string }> = [];
  for (const candidate of candidates) {
    if (used <= limitBytes) break;
    picked.push({ id: candidate.id, title: candidate.title });
    for (const file of candidate.files) {
      const left = (remainingUses.get(file.sha256) ?? 1) - 1;
      remainingUses.set(file.sha256, left);
      if (left === 0 && counted.has(file.sha256)) used -= file.size;
    }
  }
  return picked;
}

async function deletionCandidates(prisma: PrismaClient, userId: string) {
  const db = prisma as any;
  const items = await db.libraryItem.findMany({
    where: { source: 'UPLOAD', uploadedById: userId, visibility: { not: 'PUBLIC' }, digitisationOrderId: null },
    select: {
      id: true,
      title: true,
      visibility: true,
      deleteAfter: true,
      ingestedAt: true,
      media: { where: { kind: 'FILE' }, select: { sha256: true, object: { select: { size: true } } } },
      _count: { select: { lessonReferences: true } },
    },
  });
  const rank = (item: any) => (item.deleteAfter ? 0 : item.visibility === 'RELEASE_PENDING' ? 3 : item._count.lessonReferences > 0 ? 2 : 1);
  return items
    .sort((a: any, b: any) => rank(a) - rank(b) || b.ingestedAt.getTime() - a.ingestedAt.getTime())
    .map((item: any) => {
      const files = new Map<string, number>();
      for (const media of item.media) files.set(media.sha256, Number(media.object?.size ?? 0));
      return { id: item.id, title: item.title, files: [...files].map(([sha256, size]) => ({ sha256, size })) };
    });
}

async function deleteOverQuota(prisma: PrismaClient, user: { id: string; role: string }, limitBytes: number) {
  const db = prisma as any;
  const account = await storageAccount(prisma, user);
  const picked = pickForDeletion(await deletionCandidates(prisma, user.id), account.counted, limitBytes);
  const deleted: string[] = [];
  for (const item of picked) {
    try {
      const hashes = await itemObjectHashes(prisma, item.id);
      await db.libraryReleaseRequest.updateMany({ where: { itemId: item.id, status: 'PENDING' }, data: { status: 'WITHDRAWN', decidedAt: new Date() } });
      const { count } = await db.libraryItem.deleteMany({ where: { id: item.id, visibility: { not: 'PUBLIC' } } });
      if (count) {
        deleted.push(item.title);
        await freeUnusedObjects(prisma, hashes);
      }
    } catch (error) {
      logger.warn({ error, itemId: item.id, userId: user.id }, 'Deleting a recording above the storage limit failed');
    }
  }
  return deleted;
}

export async function runStorageGrace(prisma: PrismaClient, now = new Date()) {
  const db = prisma as any;
  // Plans that are not running (any more), and grace periods under way.
  const rows = await db.storageSubscription.findMany({
    where: { OR: [{ currentPeriodEnd: { lte: now } }, { status: { notIn: ['active', 'trialing', 'past_due'] } }, { overQuotaSince: { not: null } }] },
    take: 500,
  });
  const summary = { started: 0, reminded: 0, cleared: 0, deleted: 0 };
  for (const stored of rows) {
    try {
      const row = await currentStorageSubscription(prisma, stored.userId, now.getTime());
      if (!row) continue;
      const user = await db.user.findUnique({ where: { id: row.userId }, select: { ...LIBRARY_MAIL_USER_SELECT, role: true } });
      if (!user) continue;
      const fresh = await db.storageSubscription.findUnique({ where: { userId: row.userId } });
      if (storageSubscriptionActive(row, now)) {
        if (fresh.overQuotaSince) await db.storageSubscription.update({ where: { userId: row.userId }, data: { overQuotaSince: null, graceReminders: 0 } });
        continue;
      }
      const account = await storageAccount(prisma, user);
      const limitBytes = account.limitBytes ?? Infinity;
      const overBytes = account.usedBytes - limitBytes;
      const step = graceStep({ overBytes, overQuotaSince: fresh.overQuotaSince, graceReminders: fresh.graceReminders }, now);
      if (step.kind === 'CLEAR') {
        await db.storageSubscription.update({ where: { userId: row.userId }, data: { overQuotaSince: null, graceReminders: 0 } });
        summary.cleared += 1;
      } else if (step.kind === 'START' || step.kind === 'REMIND') {
        const since = fresh.overQuotaSince ?? now;
        const reminder = step.kind === 'START' ? 1 : step.reminder;
        await db.$transaction(async (tx: any) => {
          const { count } = await tx.storageSubscription.updateMany({
            where: { userId: row.userId, graceReminders: fresh.graceReminders },
            data: { overQuotaSince: since, graceReminders: reminder },
          });
          if (count) await queueStorageGraceMail(tx, { user, role: user.role, overBytes: formatBytes(overBytes), limit: formatBytes(limitBytes), deleteOn: graceDeadline(since), reminder, of: REMINDER_DAYS.length });
        });
        summary[step.kind === 'START' ? 'started' : 'reminded'] += 1;
      } else if (step.kind === 'DELETE') {
        const deleted = await deleteOverQuota(prisma, user, limitBytes);
        await db.storageSubscription.update({ where: { userId: row.userId }, data: { overQuotaSince: null, graceReminders: 0, graceDeletedAt: now } });
        if (deleted.length) await queueStorageDeletedMail(prisma, { user, role: user.role, titles: deleted, limit: formatBytes(limitBytes) });
        summary.deleted += deleted.length;
        logger.info({ userId: row.userId, deleted: deleted.length }, 'Private recordings above the storage limit deleted after the grace period');
      }
    } catch (error) {
      logger.warn({ error, userId: stored.userId }, 'Storage grace step failed; trying again later');
    }
  }
  return summary;
}

export function scheduleStorageGrace(prisma: PrismaClient): void {
  const tick = () => void runStorageGrace(prisma).catch((error) => logger.warn({ error }, 'Storage grace run skipped'));
  setTimeout(tick, 2 * 60_000).unref();
  setInterval(tick, 60 * 60 * 1000).unref();
}
