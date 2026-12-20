import type { PrismaClient } from '@my-music-coach/database';
import { logger } from '../utils/logger.js';
import { enqueueMail } from './mailOutbox.js';
import { GB, TEACHER_FREE_GB_KEY, parseFreeGb } from './recordingStorage.js';
import { storageSubscriptionActive } from './storagePlans.js';

// Capacity of the recording store, before and while storage plans are sold
// (docs/plans/teacher-recordings.md, step 5).
//
// - The disk: Garage's own metrics (garage_local_disk_total / _avail for its
//   data volume), read from GARAGE_METRICS_URL. The data disk is shared with
//   other data, so its real free space is what counts, not Garage's layout
//   capacity.
// - Promised: what teachers may store - the free space of every teacher,
//   bonuses and active plans - plus what admins (no limit) actually store.
// - Used by recordings: private and pending recordings, each file once.
//
// Rules:
// - an e-mail to the staff when the disk passes 70% (again after 7 days
//   while it stays above);
// - no new plan and no upgrade while the space promised passes 150% of the
//   disk (and an e-mail when that starts);
// - plans go on sale only after an admin recorded a verified off-site backup
//   of the private recordings, with a test restore, within the last 35 days.

export const DISK_WARN_RATIO = 0.7;
export const PROMISE_LIMIT_RATIO = 1.5;
export const BACKUP_MAX_AGE_DAYS = 35;
export const BACKUP_CHECK_KEY = 'recordings.backup.lastCheck';
const WARNED_KEY = 'recordings.capacity.warned';
const REWARN_MS = 7 * 24 * 60 * 60 * 1000;

export type DiskStatus = { totalBytes: number; freeBytes: number } | null;

// Injected in tests.
export const diskProvider = {
  read: readGarageDisk,
};

export function parseGarageDisk(metrics: string): DiskStatus {
  const value = (name: string) => {
    const match = metrics.match(new RegExp(`^${name}\\{[^}]*volume="data"[^}]*\\}\\s+([0-9.eE+]+)\\s*$`, 'm'));
    return match ? Number(match[1]) : NaN;
  };
  const totalBytes = value('garage_local_disk_total');
  const freeBytes = value('garage_local_disk_avail');
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes) || freeBytes < 0) return null;
  return { totalBytes, freeBytes: Math.min(freeBytes, totalBytes) };
}

async function readGarageDisk(): Promise<DiskStatus> {
  const url = process.env.GARAGE_METRICS_URL;
  if (!url) return null;
  try {
    const headers: Record<string, string> = {};
    if (process.env.GARAGE_METRICS_TOKEN) headers.authorization = `Bearer ${process.env.GARAGE_METRICS_TOKEN}`;
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return parseGarageDisk(await response.text());
  } catch (error) {
    logger.warn({ error }, 'Garage disk metrics unavailable');
    return null;
  }
}

export type BackupCheck = { checkedAt: string; location: string; restoredFile: string; note: string | null; checkedBy: string };

export function parseBackupCheck(value: string | null | undefined): BackupCheck | null {
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed?.checkedAt && parsed?.location ? parsed : null;
  } catch {
    return null;
  }
}

export function backupCurrent(check: BackupCheck | null, now = Date.now()): boolean {
  return Boolean(check && now - new Date(check.checkedAt).getTime() <= BACKUP_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
}

export async function storageCapacity(prisma: PrismaClient, now = Date.now()) {
  const [disk, teachers, freeSetting, bonuses, plans, adminUse, recordingsUse, backupSetting] = await Promise.all([
    diskProvider.read(),
    prisma.user.count({ where: { role: 'TEACHER' } }),
    prisma.adminSetting.findUnique({ where: { key: TEACHER_FREE_GB_KEY } }),
    (prisma as any).userStorageBonus.findMany({ select: { bytes: true, user: { select: { role: true } } } }),
    (prisma as any).storageSubscription.findMany({ select: { bytes: true, status: true, currentPeriodEnd: true, user: { select: { role: true } } } }),
    countedBytes(prisma, true),
    countedBytes(prisma, false),
    prisma.adminSetting.findUnique({ where: { key: BACKUP_CHECK_KEY } }),
  ]);
  const freeBytes = Math.round(parseFreeGb(freeSetting?.value) * GB);
  const teacherRows = (rows: any[]) => rows.filter((row) => row.user?.role === 'TEACHER');
  const bonusBytes = teacherRows(bonuses).reduce((sum: number, row: any) => sum + Number(row.bytes), 0);
  const active = teacherRows(plans).filter((row: any) => storageSubscriptionActive(row));
  const planBytes = active.reduce((sum: number, row: any) => sum + Number(row.bytes), 0);
  const promisedBytes = teachers * freeBytes + bonusBytes + planBytes + adminUse;
  const backup = parseBackupCheck(backupSetting?.value);
  const usedRatio = disk ? (disk.totalBytes - disk.freeBytes) / disk.totalBytes : null;
  const promisedRatio = disk ? promisedBytes / disk.totalBytes : null;
  const warnings: string[] = [];
  if (!disk) warnings.push('The disk size is unknown (Garage metrics unavailable) - plans are not paused for it.');
  if (usedRatio != null && usedRatio >= DISK_WARN_RATIO) warnings.push(`The disk is ${Math.round(usedRatio * 100)}% full.`);
  if (promisedRatio != null && promisedRatio > PROMISE_LIMIT_RATIO) warnings.push(`The space promised is ${Math.round(promisedRatio * 100)}% of the disk - new plans and upgrades are paused.`);
  if (!backupCurrent(backup, now)) warnings.push(backup ? `The last off-site backup check is older than ${BACKUP_MAX_AGE_DAYS} days.` : 'No off-site backup of private recordings has been verified.');
  return {
    disk: disk ? { totalBytes: disk.totalBytes, freeBytes: disk.freeBytes, usedBytes: disk.totalBytes - disk.freeBytes, usedRatio: usedRatio as number } : null,
    teachers,
    freeBytesPerTeacher: freeBytes,
    bonusBytes,
    activePlans: active.length,
    planBytes,
    adminBytes: adminUse,
    promisedBytes,
    promisedRatio,
    recordingsBytes: recordingsUse,
    plansPaused: promisedRatio != null && promisedRatio > PROMISE_LIMIT_RATIO,
    backup,
    backupCurrent: backupCurrent(backup, now),
    warnings,
  };
}

// Private and pending uploads (not digitisation deliveries), each file once
// per person - as recordingStorage counts the space. adminsOnly: what the
// admins (no limit) store.
async function countedBytes(prisma: PrismaClient, adminsOnly: boolean): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ bytes: bigint | number | null }>>(`
    WITH files AS (
      SELECT DISTINCT i."uploadedById", m."sha256"
      FROM "LibraryItemMedia" m
      JOIN "LibraryItem" i ON i."id" = m."itemId"
      ${adminsOnly ? 'JOIN "User" u ON u."id" = i."uploadedById" AND u."role" = \'ADMIN\'' : ''}
      WHERE i."source" = 'UPLOAD' AND i."visibility" <> 'PUBLIC' AND i."digitisationOrderId" IS NULL AND m."kind" = 'FILE' AND i."uploadedById" IS NOT NULL
    )
    SELECT SUM(o."size")::bigint AS "bytes" FROM files f JOIN "LibraryMediaObject" o ON o."sha256" = f."sha256"`);
  return Number(rows[0]?.bytes ?? 0);
}

// Why plans cannot go on sale (empty: they can).
export function onSaleBlockers(capacity: Awaited<ReturnType<typeof storageCapacity>>): string[] {
  const blockers: string[] = [];
  if (!capacity.backupCurrent) blockers.push(`Record a verified off-site backup of private recordings (with a test restore) first - at most ${BACKUP_MAX_AGE_DAYS} days old.`);
  if (capacity.plansPaused) blockers.push('The space promised is above 150% of the disk - grow the disk first.');
  return blockers;
}

// ── Hourly: warn the staff ──────────────────────────────────────────────────
type Warned = { disk?: string | null; promised?: string | null };

export async function runCapacityWarnings(prisma: PrismaClient, frontendUrl: string, now = Date.now()) {
  const capacity = await storageCapacity(prisma, now);
  const setting = await prisma.adminSetting.findUnique({ where: { key: WARNED_KEY } });
  let warned: Warned = {};
  try {
    warned = JSON.parse(setting?.value ?? '{}') ?? {};
  } catch {
    warned = {};
  }
  const due = (last: string | null | undefined) => !last || now - new Date(last).getTime() >= REWARN_MS;
  const next: Warned = { ...warned };
  const lines: string[] = [];
  const diskHigh = capacity.disk != null && capacity.disk.usedRatio >= DISK_WARN_RATIO;
  if (diskHigh && due(warned.disk)) {
    lines.push(`The recording disk is ${Math.round(capacity.disk!.usedRatio * 100)}% full: ${gb(capacity.disk!.usedBytes)} of ${gb(capacity.disk!.totalBytes)} used, ${gb(capacity.disk!.freeBytes)} free.`);
    next.disk = new Date(now).toISOString();
  } else if (capacity.disk && !diskHigh) next.disk = null;
  if (capacity.plansPaused && due(warned.promised)) {
    lines.push(`The space promised to teachers is ${Math.round(capacity.promisedRatio! * 100)}% of the disk (${gb(capacity.promisedBytes)} promised): new storage plans and upgrades are paused until the disk grows.`);
    next.promised = new Date(now).toISOString();
  } else if (capacity.disk && !capacity.plansPaused) next.promised = null;
  if (JSON.stringify(next) !== JSON.stringify(warned)) {
    await prisma.$transaction(async (tx: any) => {
      await tx.adminSetting.upsert({ where: { key: WARNED_KEY }, create: { key: WARNED_KEY, value: JSON.stringify(next) }, update: { value: JSON.stringify(next) } });
      if (lines.length) {
        const { staffRecipients } = await import('./supportMail.js');
        const recipients = await staffRecipients(tx);
        const html = `<div style="font-family:sans-serif;font-size:15px;color:#1f2937;line-height:1.5;max-width:560px">
          ${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}
          <p><a href="${escapeHtml(`${frontendUrl}/admin?tab=library`)}">Open the capacity overview</a></p>
        </div>`;
        await enqueueMail(tx, { kind: 'LIBRARY', recipients, subject: 'Recording storage: capacity warning', html });
      }
    });
  }
  return { sent: lines.length, capacity };
}

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

export function scheduleCapacityWarnings(prisma: PrismaClient, frontendUrl: () => string): void {
  const tick = () => void runCapacityWarnings(prisma, frontendUrl()).catch((error) => logger.warn({ error }, 'Capacity check skipped'));
  setTimeout(tick, 3 * 60_000).unref();
  setInterval(tick, 60 * 60 * 1000).unref();
}
