// Teachers' own recordings, step 5 (docs/plans/teacher-recordings.md):
// the capacity of the recording store against a real PostgreSQL with every
// migration applied - space promised, the 70% disk warning (once, again
// after 7 days), plans paused above 150%, and no plans on sale without a
// verified off-site backup. The disk is a fixture (Garage's metrics).
// Runs only with TEST_DATABASE_URL set.

import { PrismaClient } from '@my-music-coach/database';
import { libraryRecordingResolvers } from '../resolvers/libraryRecordings';
import { BACKUP_CHECK_KEY, diskProvider, runCapacityWarnings, storageCapacity } from '../lib/storageCapacity';
import { STORAGE_ON_SALE_KEY, STORAGE_PLANS_KEY, createStorageCheckout } from '../lib/storagePlans';
import { GB, TEACHER_FREE_GB_KEY } from '../lib/recordingStorage';
import { fxTable } from '../lib/fxRates';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

suite('Recording storage capacity (database)', () => {
  let prisma: PrismaClient;
  const users: Record<string, { id: string; role: string; email: string }> = {};
  const Q = libraryRecordingResolvers.Query as any;
  const M = libraryRecordingResolvers.Mutation as any;
  const ctx = (who: string) => ({ prisma, user: users[who] } as any);
  const KEYS = [TEACHER_FREE_GB_KEY, STORAGE_ON_SALE_KEY, STORAGE_PLANS_KEY, BACKUP_CHECK_KEY, 'recordings.capacity.warned'];
  let saved: Array<{ key: string; value: string }> = [];
  let disk = { totalBytes: 1000 * GB, freeBytes: 900 * GB };
  const read = diskProvider.read;
  const warningMails = () => prisma.mailOutboxMessage.count({ where: { subject: 'Recording storage: capacity warning' } });

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'jwt-test';
    await fxTable((async () => {
      throw new Error('offline');
    }) as any);
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    saved = await prisma.adminSetting.findMany({ where: { key: { in: KEYS } } });
    await prisma.adminSetting.deleteMany({ where: { key: { in: KEYS } } });
    for (const [key, role] of [['teacher', 'TEACHER'], ['planTeacher', 'TEACHER'], ['admin', 'ADMIN']] as const) {
      const row = await prisma.user.create({ data: { email: `${key}@capacity.test`, role } as any });
      users[key] = { id: row.id, role, email: row.email };
    }
    await prisma.adminSetting.create({ data: { key: TEACHER_FREE_GB_KEY, value: '5' } });
    await (prisma as any).storageSubscription.create({
      data: { userId: users.planTeacher.id, plan: 'S50', bytes: BigInt(50 * GB), currency: 'CHF', amountCents: 1000, status: 'active', stripeSubscriptionId: 'sub_capacity_test', currentPeriodEnd: new Date(Date.now() + 20 * DAY) },
    });
    await (prisma as any).userStorageBonus.create({ data: { userId: users.teacher.id, bytes: BigInt(3 * GB), note: 'test', setById: users.admin.id } });
    diskProvider.read = async () => disk;
  });

  afterAll(async () => {
    diskProvider.read = read;
    await prisma.adminSetting.deleteMany({ where: { key: { in: KEYS } } });
    for (const row of saved) await prisma.adminSetting.create({ data: row });
    await (prisma as any).storageSubscription.deleteMany({ where: { userId: users.planTeacher.id } });
    await (prisma as any).userStorageBonus.deleteMany({ where: { userId: users.teacher.id } });
    await prisma.$disconnect();
  });

  it('adds up the space promised: every teacher\'s free space, bonuses, active plans, admins\' own use', async () => {
    const teachers = await prisma.user.count({ where: { role: 'TEACHER' } });
    const capacity = await storageCapacity(prisma);
    expect(capacity.teachers).toBe(teachers);
    expect(capacity.bonusBytes).toBe(3 * GB);
    expect(capacity.activePlans).toBe(1);
    expect(capacity.planBytes).toBe(50 * GB);
    expect(capacity.promisedBytes).toBe(teachers * 5 * GB + 3 * GB + 50 * GB + capacity.adminBytes);
    expect(capacity.disk).toMatchObject({ totalBytes: 1000 * GB, usedBytes: 100 * GB, usedRatio: 0.1 });
    expect(capacity.plansPaused).toBe(false);
    expect(capacity.backupCurrent).toBe(false);
    expect(capacity.warnings).toContain('No off-site backup of private recordings has been verified.');
  });

  it('puts plans on sale only after a verified off-site backup', async () => {
    const plans = [{ id: 'S20', gigabytes: 20, priceChf: 5 }];
    await expect(M.updateStoragePlans(null, { plans, onSale: true }, ctx('admin'))).rejects.toThrow('off-site backup');
    // Saving prices while off sale is fine.
    expect((await M.updateStoragePlans(null, { plans, onSale: false }, ctx('admin'))).onSale).toBe(false);
    await expect(M.recordStorageBackupCheck(null, { location: 'Hetzner Storage Box', restoredFile: '' }, ctx('admin'))).rejects.toThrow('Name the recording file');
    await expect(M.recordStorageBackupCheck(null, { location: 'x', restoredFile: 'y' }, ctx('teacher'))).rejects.toThrow();
    const after = await M.recordStorageBackupCheck(null, { location: 'Hetzner Storage Box (test)', restoredFile: 'ab12….flac', note: 'restic, nightly' }, ctx('admin'));
    expect(after).toMatchObject({ backupCurrent: true, onSaleBlockers: [], backup: { location: 'Hetzner Storage Box (test)' } });
    expect((await M.updateStoragePlans(null, { plans, onSale: true }, ctx('admin'))).onSale).toBe(true);
    expect(await (prisma as any).adminAuditLog.count({ where: { action: 'record-backup-check' } })).toBeGreaterThan(0);
    // A check older than 35 days no longer counts.
    const old = { ...after.backup, checkedAt: new Date(Date.now() - 36 * DAY).toISOString(), checkedBy: users.admin.id };
    await prisma.adminSetting.update({ where: { key: BACKUP_CHECK_KEY }, data: { value: JSON.stringify(old) } });
    const stale = await Q.recordingStorageCapacity(null, {}, ctx('admin'));
    expect(stale.backupCurrent).toBe(false);
    expect(stale.warnings.join(' ')).toContain('older than 35 days');
  });

  it('e-mails the staff once when the disk passes 70%, again after 7 days, and resets below', async () => {
    const before = await warningMails();
    disk = { totalBytes: 1000 * GB, freeBytes: 250 * GB };
    const now = Date.now();
    expect((await runCapacityWarnings(prisma, 'https://mymusic.test', now)).sent).toBe(1);
    expect((await runCapacityWarnings(prisma, 'https://mymusic.test', now + DAY)).sent).toBe(0);
    expect((await runCapacityWarnings(prisma, 'https://mymusic.test', now + 8 * DAY)).sent).toBe(1);
    expect(await warningMails()).toBe(before + 2);
    const mail = await prisma.mailOutboxMessage.findFirstOrThrow({ where: { subject: 'Recording storage: capacity warning' }, orderBy: { createdAt: 'desc' } });
    expect(mail.html).toContain('75% full');
    // Below 70%: nothing, and the next crossing warns at once.
    disk = { totalBytes: 1000 * GB, freeBytes: 500 * GB };
    expect((await runCapacityWarnings(prisma, 'https://mymusic.test', now + 9 * DAY)).sent).toBe(0);
    disk = { totalBytes: 1000 * GB, freeBytes: 200 * GB };
    expect((await runCapacityWarnings(prisma, 'https://mymusic.test', now + 9 * DAY + 1000)).sent).toBe(1);
  });

  it('pauses new plans and upgrades above 150% of the disk, and says so', async () => {
    const promised = (await storageCapacity(prisma)).promisedBytes;
    disk = { totalBytes: Math.floor(promised / 1.6), freeBytes: Math.floor(promised / 1.6) * 0.9 };
    const capacity = await Q.recordingStorageCapacity(null, {}, ctx('admin'));
    expect(capacity.plansPaused).toBe(true);
    expect(capacity.onSaleBlockers.join(' ')).toContain('above 150%');
    await expect(createStorageCheckout(prisma, users.teacher, 'S20', 'CHF', 'https://mymusic.test')).rejects.toThrow('paused');
    const sent = await runCapacityWarnings(prisma, 'https://mymusic.test');
    expect(sent.sent).toBe(1);
    const mail = await prisma.mailOutboxMessage.findFirstOrThrow({ where: { subject: 'Recording storage: capacity warning' }, orderBy: { createdAt: 'desc' } });
    expect(mail.html).toContain('paused');
    // Unknown disk: never paused for it, but the admin sees why.
    diskProvider.read = async () => null;
    const unknown = await storageCapacity(prisma);
    expect(unknown.plansPaused).toBe(false);
    expect(unknown.warnings[0]).toContain('disk size is unknown');
    diskProvider.read = async () => disk;
  });
});
