import { GraphQLError } from 'graphql';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import type { PrismaClient } from '@my-music-coach/database';
import { libraryObjectStore, objectKey, type ObjectStore } from './libraryMediaStore.js';
import { logger } from '../utils/logger.js';
import { activePlanBytes, storageSubscriptionActive } from './storagePlans.js';

// Storage space for teachers' own recordings (docs/plans/teacher-recordings.md).
//
// Used space = the files of a person's private and pending uploads
// (LibraryItem source UPLOAD, visibility PRIVATE or RELEASE_PENDING), each
// file counted once even when two recordings share it. Published recordings
// are Library content and don't count; digitised records (also source
// UPLOAD, with a digitisationOrderId) are stored free for the life of the
// account and don't count either. Restored versions and thumbnails are ours and never count.
//
// Limit: admins have none. Teachers get the free space (AdminSetting
// recordings.storage.teacherFreeGb, 5 GB) plus an admin's bonus
// (UserStorageBonus) plus an active paid plan (lib/storagePlans.ts). Units are decimal
// (1 GB = 10^9 bytes), as storage is sold.

export const GB = 1_000_000_000;
export const TEACHER_FREE_GB_KEY = 'recordings.storage.teacherFreeGb';
export const DEFAULT_TEACHER_FREE_GB = 5;
const MAX_FREE_GB = 10_000;

type User = { id: string; role: string };

export function parseFreeGb(value: string | null | undefined): number {
  const number = Number(value);
  return value != null && value !== '' && Number.isFinite(number) && number >= 0 && number <= MAX_FREE_GB ? number : DEFAULT_TEACHER_FREE_GB;
}

// 1.234 GB, 950 MB, 12 KB - for messages; the web formats its own.
export function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1).replace(/\.0$/, '')} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

export interface StorageAccount {
  usedBytes: number;
  // null = no limit (admins).
  limitBytes: number | null;
  freeBytes: number;
  bonusBytes: number;
  // The extra space of an active storage plan.
  planBytes: number;
}

// The distinct files counted for this person, with their sizes.
async function countedFiles(prisma: PrismaClient, userId: string): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<Array<{ sha256: string; size: number }>>`
    SELECT DISTINCT m."sha256", o."size"
    FROM "LibraryItemMedia" m
    JOIN "LibraryItem" i ON i."id" = m."itemId"
    JOIN "LibraryMediaObject" o ON o."sha256" = m."sha256"
    WHERE i."source" = 'UPLOAD' AND i."uploadedById" = ${userId} AND i."visibility" <> 'PUBLIC' AND i."digitisationOrderId" IS NULL AND m."kind" = 'FILE'`;
  return new Map(rows.map((row) => [row.sha256, Number(row.size)]));
}

export async function storageAccount(prisma: PrismaClient, user: User): Promise<StorageAccount & { counted: Map<string, number> }> {
  const counted = await countedFiles(prisma, user.id);
  const usedBytes = [...counted.values()].reduce((sum, size) => sum + size, 0);
  if (user.role === 'ADMIN') return { usedBytes, limitBytes: null, freeBytes: 0, bonusBytes: 0, planBytes: 0, counted };
  if (user.role !== 'TEACHER') return { usedBytes, limitBytes: 0, freeBytes: 0, bonusBytes: 0, planBytes: 0, counted };
  const [setting, bonus, planBytes] = await Promise.all([
    prisma.adminSetting.findUnique({ where: { key: TEACHER_FREE_GB_KEY } }),
    (prisma as any).userStorageBonus.findUnique({ where: { userId: user.id } }),
    activePlanBytes(prisma, user.id),
  ]);
  const freeBytes = Math.round(parseFreeGb(setting?.value) * GB);
  const bonusBytes = bonus ? Number(bonus.bytes) : 0;
  return { usedBytes, limitBytes: freeBytes + bonusBytes + planBytes, freeBytes, bonusBytes, planBytes, counted };
}

function noSpace(message: string): never {
  throw new GraphQLError(message, { extensions: { code: 'STORAGE_FULL' } });
}

// Called for each file of a private upload before it is stored: refuses it
// when it would not fit. A file the person already has counts nothing.
export class StorageBudget {
  private remaining: number | null;
  private readonly counted: Set<string>;

  constructor(account: { usedBytes: number; limitBytes: number | null; counted: Map<string, number> }) {
    this.remaining = account.limitBytes === null ? null : account.limitBytes - account.usedBytes;
    this.counted = new Set(account.counted.keys());
  }

  take(sha256: string, bytes: number, fileNumber: number): void {
    if (this.counted.has(sha256)) return;
    if (this.remaining !== null) {
      if (bytes > this.remaining) {
        noSpace(
          this.remaining <= 0
            ? 'Your recording space is full. Delete private recordings, publish some in the Library, or ask for more space.'
            : `Not enough space for file ${fileNumber} (${formatBytes(bytes)}): ${formatBytes(this.remaining)} left. Delete private recordings, publish some in the Library, or ask for more space.`,
        );
      }
      this.remaining -= bytes;
    }
    this.counted.add(sha256);
  }
}

// Before handing out an upload link: refuse at once when the space is full.
export async function assertStorageLeft(prisma: PrismaClient, user: User): Promise<void> {
  const account = await storageAccount(prisma, user);
  if (account.limitBytes !== null && account.usedBytes >= account.limitBytes) {
    noSpace('Your recording space is full. Delete private recordings, publish some in the Library, or ask for more space.');
  }
}

// The largest private recordings, to help free space.
export async function largestPrivateRecordings(prisma: PrismaClient, userId: string, limit = 5) {
  const rows = await prisma.$queryRaw<Array<{ id: string; title: string; bytes: bigint | number }>>`
    SELECT i."id", i."title", SUM(o."size")::bigint AS "bytes"
    FROM "LibraryItem" i
    JOIN (SELECT DISTINCT "itemId", "sha256" FROM "LibraryItemMedia" WHERE "kind" = 'FILE') m ON m."itemId" = i."id"
    JOIN "LibraryMediaObject" o ON o."sha256" = m."sha256"
    WHERE i."source" = 'UPLOAD' AND i."uploadedById" = ${userId} AND i."visibility" <> 'PUBLIC' AND i."digitisationOrderId" IS NULL
    GROUP BY i."id", i."title"
    ORDER BY "bytes" DESC
    LIMIT ${limit}`;
  return rows.map((row) => ({ id: row.id, title: row.title, bytes: Number(row.bytes) }));
}

// Bytes per item (its distinct files), for the recordings list.
export async function itemBytes(prisma: PrismaClient, itemIds: string[]): Promise<Map<string, number>> {
  if (itemIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Array<{ itemId: string; bytes: bigint | number }>>`
    SELECT m."itemId", SUM(o."size")::bigint AS "bytes"
    FROM (SELECT DISTINCT "itemId", "sha256" FROM "LibraryItemMedia" WHERE "kind" = 'FILE' AND "itemId" = ANY(${itemIds})) m
    JOIN "LibraryMediaObject" o ON o."sha256" = m."sha256"
    GROUP BY m."itemId"`;
  return new Map(rows.map((row) => [row.itemId, Number(row.bytes)]));
}

// Every stored file of an item (originals and restored versions).
export async function itemObjectHashes(prisma: PrismaClient, itemId: string): Promise<string[]> {
  const [media, restorations] = await Promise.all([
    prisma.libraryItemMedia.findMany({ where: { itemId }, select: { sha256: true } }),
    (prisma as any).libraryAudioRestoration.findMany({ where: { itemId }, select: { sha256: true } }),
  ]);
  return [...new Set([...media, ...restorations].map((row: { sha256: string }) => row.sha256))];
}

// Every place that refers to a stored file: Library items and restored
// versions by relation; policy PDFs and support-ticket attachments by hash
// (a customer may attach the very audio file of a recording), and a
// digitisation customer's own return label.
export async function objectInUse(prisma: PrismaClient, sha256: string): Promise<boolean> {
  const [uses, restorations, policies, attachments, returnLabels] = await Promise.all([
    prisma.libraryItemMedia.count({ where: { sha256 } }),
    (prisma as any).libraryAudioRestoration.count({ where: { sha256 } }),
    (prisma as any).policyDocument.count({ where: { fileSha256: sha256 } }),
    prisma.$queryRaw<Array<{ count: bigint | number }>>`
      SELECT COUNT(*) AS "count" FROM "TicketMessage"
      WHERE "attachments" @> ${JSON.stringify([{ sha256 }])}::jsonb`,
    // A customer's own return label (digitisation, returnMethod OWN_LABEL).
    prisma.$queryRaw<Array<{ count: bigint | number }>>`
      SELECT COUNT(*) AS "count" FROM "DigitisationOrder"
      WHERE "returnLabel" @> ${JSON.stringify({ sha256 })}::jsonb`,
  ]);
  return uses > 0 || restorations > 0 || policies > 0 || Number(attachments[0]?.count ?? 0) > 0 || Number(returnLabels[0]?.count ?? 0) > 0;
}

// Removes stored files nothing uses any more (no item, no restored version),
// so deleting a recording really frees the space on disk. Content-addressed:
// a file another recording still uses stays. A failure is logged, never
// thrown - the recording is already gone.
export async function freeUnusedObjects(prisma: PrismaClient, hashes: string[], store?: ObjectStore): Promise<number> {
  let freed = 0;
  for (const sha256 of new Set(hashes)) {
    try {
      if (await objectInUse(prisma, sha256)) continue;
      const removed = await prisma.libraryMediaObject.deleteMany({ where: { sha256 } });
      if (removed.count === 0) continue;
      store ??= libraryObjectStore();
      await store.send(new DeleteObjectCommand({ Bucket: store.bucket, Key: objectKey(sha256) }));
      freed += 1;
    } catch (error) {
      logger.warn({ error, sha256 }, 'Unused Library file not removed');
    }
  }
  return freed;
}

// Admin overview: everyone with private uploads or a bonus, fullest first.
export async function storageOverview(prisma: PrismaClient) {
  // Bytes: each file once per person (two recordings may share one), as
  // in storageAccount; recordings: counted separately.
  const usage = await prisma.$queryRaw<Array<{ userId: string; bytes: bigint | number; recordings: bigint | number }>>`
    WITH counted AS (
      SELECT i."uploadedById" AS "userId", m."sha256", i."id" AS "itemId"
      FROM "LibraryItemMedia" m JOIN "LibraryItem" i ON i."id" = m."itemId"
      WHERE i."source" = 'UPLOAD' AND i."visibility" <> 'PUBLIC' AND i."digitisationOrderId" IS NULL AND m."kind" = 'FILE' AND i."uploadedById" IS NOT NULL
    ),
    files AS (SELECT DISTINCT "userId", "sha256" FROM counted)
    SELECT f."userId", SUM(o."size")::bigint AS "bytes",
           (SELECT COUNT(DISTINCT c."itemId") FROM counted c WHERE c."userId" = f."userId") AS "recordings"
    FROM files f JOIN "LibraryMediaObject" o ON o."sha256" = f."sha256"
    GROUP BY f."userId"`;
  const bonuses: Array<{ userId: string; bytes: bigint; note: string | null }> = await (prisma as any).userStorageBonus.findMany();
  const plans: Array<{ userId: string; plan: string; bytes: bigint; status: string; currentPeriodEnd: Date; overQuotaSince: Date | null }> =
    await (prisma as any).storageSubscription.findMany();
  const ids = [...new Set([...usage.map((row) => row.userId), ...bonuses.map((row) => row.userId), ...plans.map((row) => row.userId)])];
  if (ids.length === 0) return [];
  const [users, setting] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true, role: true, profile: { select: { displayName: true } } } }),
    prisma.adminSetting.findUnique({ where: { key: TEACHER_FREE_GB_KEY } }),
  ]);
  const freeBytes = Math.round(parseFreeGb(setting?.value) * GB);
  return users
    .map((user) => {
      const used = usage.find((row) => row.userId === user.id);
      const bonus = bonuses.find((row) => row.userId === user.id);
      const bonusBytes = bonus ? Number(bonus.bytes) : 0;
      const plan = plans.find((row) => row.userId === user.id);
      const planActive = Boolean(plan && storageSubscriptionActive(plan));
      const planBytes = planActive ? Number(plan!.bytes) : 0;
      return {
        userId: user.id,
        displayName: user.profile?.displayName || user.email,
        email: user.email,
        role: user.role,
        usedBytes: used ? Number(used.bytes) : 0,
        privateRecordings: used ? Number(used.recordings) : 0,
        bonusBytes,
        bonusNote: bonus?.note ?? null,
        limitBytes: user.role === 'ADMIN' ? null : user.role === 'TEACHER' ? freeBytes + bonusBytes + planBytes : 0,
        plan: plan ? plan.plan : null,
        planActive,
        planBytes,
        overQuotaSince: plan?.overQuotaSince ?? null,
      };
    })
    .sort((a, b) => b.usedBytes - a.usedBytes);
}
