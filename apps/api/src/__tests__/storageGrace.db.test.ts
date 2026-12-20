// Storage plans, step 3 (docs/plans/teacher-recordings.md), against a real
// PostgreSQL with every migration applied: an active plan adds its space;
// when it ends above the free space the grace period runs - e-mails on
// day 0, 5 and 9, deletion on day 10 (recordings waiting for deletion
// first, then newest first, pending ones last) - and the ZIP link only
// opens the owner's private recordings. Runs only with TEST_DATABASE_URL.

import { PrismaClient } from '@my-music-coach/database';
import { libraryRecordingResolvers } from '../resolvers/libraryRecordings';
import { TEACHER_FREE_GB_KEY, storageAccount } from '../lib/recordingStorage';
import { runStorageGrace } from '../lib/storageGrace';
import { privateRecordingZipEntries } from '../lib/recordingsZip';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

suite('Storage plans and the grace period (database)', () => {
  let prisma: PrismaClient;
  const users: Record<string, { id: string; role: string }> = {};
  const Q = libraryRecordingResolvers.Query as any;
  const ctx = (who: string) => ({ prisma, user: users[who] } as any);
  const sha = (name: string) => `grace${name}`.padEnd(64, '0');
  const items: Record<string, string> = {};
  let previousFree: { value: string } | null = null;
  const secret = process.env.JWT_SECRET;
  const T0 = new Date('2027-01-10T08:00:00Z');

  async function object(name: string, size: number) {
    await prisma.libraryMediaObject.create({ data: { sha256: sha(name), contentType: 'audio/mpeg', size } });
  }

  async function recording(key: string, owner: string, visibility: string, files: string[], ingestedAt: Date, extra: Record<string, unknown> = {}) {
    const item = await prisma.libraryItem.create({
      data: {
        source: 'UPLOAD', ark: `grace-test-${key}`, category: 'AUDIO_RECORDING', title: `Grace ${key}`, permalink: '',
        uploadedById: users[owner].id, visibility, ingestedAt,
        media: { create: files.map((name, position) => ({ kind: 'FILE', position, sha256: sha(name), sourceUrl: `/test/${name}` })) },
        ...extra,
      } as any,
    });
    items[key] = item.id;
  }

  const outbox = () => (prisma as any).mailOutboxMessage.findMany({ where: { recipients: { has: 'teacher@grace.test' } }, orderBy: { createdAt: 'asc' } });
  const plan = () => (prisma as any).storageSubscription.findUnique({ where: { userId: users.teacher.id } });
  const left = async () => (await prisma.libraryItem.findMany({ where: { ark: { startsWith: 'grace-test-' }, uploadedById: users.teacher.id }, select: { title: true } })).map((row) => row.title).sort();

  beforeAll(async () => {
    process.env.JWT_SECRET = 'grace-test-secret';
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    for (const [key, role] of [['teacher', 'TEACHER'], ['other', 'TEACHER']] as const) {
      const row = await prisma.user.create({ data: { email: `${key}@grace.test`, role, profile: { create: { displayName: `Grace ${key}` } } } as any });
      users[key] = { id: row.id, role };
    }
    // 3,000 bytes free for teachers in this suite.
    previousFree = await prisma.adminSetting.findUnique({ where: { key: TEACHER_FREE_GB_KEY } });
    await prisma.adminSetting.upsert({ where: { key: TEACHER_FREE_GB_KEY }, create: { key: TEACHER_FREE_GB_KEY, value: '0.000003' }, update: { value: '0.000003' } } as any);
    for (const [name, size] of [['old', 1000], ['mid', 1500], ['new', 2000], ['pending', 1200], ['binned', 800], ['pub', 5000], ['others', 100]] as const) await object(name, size);
    await recording('old', 'teacher', 'PRIVATE', ['old'], new Date('2026-01-01'));
    await recording('mid', 'teacher', 'PRIVATE', ['mid'], new Date('2026-06-01'));
    await recording('new', 'teacher', 'PRIVATE', ['new'], new Date('2026-12-01'));
    await recording('pending', 'teacher', 'RELEASE_PENDING', ['pending'], new Date('2026-12-05'));
    await recording('binned', 'teacher', 'PRIVATE', ['binned'], new Date('2025-01-01'), { deletionRequestedAt: T0, deleteAfter: new Date(T0.getTime() + 30 * DAY) });
    await recording('pub', 'teacher', 'PUBLIC', ['pub'], new Date('2026-12-06'));
    await recording('others', 'other', 'PRIVATE', ['others'], new Date('2026-12-06'));
    // An active plan of 4,000 bytes: 7,000 in all; 6,500 used.
    await (prisma as any).storageSubscription.create({
      data: {
        userId: users.teacher.id, plan: 'S20', bytes: 4000n, currency: 'EUR', amountCents: 500, status: 'active',
        stripeSubscriptionId: 'sub_grace_test', currentPeriodEnd: new Date(Math.max(Date.now(), T0.getTime()) + 20 * DAY),
      },
    });
  });

  afterAll(async () => {
    process.env.JWT_SECRET = secret;
    await prisma.libraryItem.deleteMany({ where: { ark: { startsWith: 'grace-test-' } } });
    await prisma.libraryMediaObject.deleteMany({ where: { sha256: { startsWith: 'grace' } } });
    await (prisma as any).mailOutboxMessage.deleteMany({ where: { recipients: { has: 'teacher@grace.test' } } });
    if (previousFree) await prisma.adminSetting.update({ where: { key: TEACHER_FREE_GB_KEY }, data: { value: previousFree.value } });
    else await prisma.adminSetting.deleteMany({ where: { key: TEACHER_FREE_GB_KEY } });
    await prisma?.$disconnect();
  });

  it('an active plan adds its space', async () => {
    const account = await storageAccount(prisma, users.teacher);
    expect(account).toMatchObject({ usedBytes: 6500, freeBytes: 3000, planBytes: 4000, limitBytes: 7000 });
    const storage = await Q.myRecordingStorage(null, {}, ctx('teacher'));
    expect(storage.plan).toMatchObject({ plan: 'S20', gigabytes: 4000 / 1e9, currency: 'EUR', amountCents: 500, active: true });
    expect(storage.grace).toBeNull();
    expect(storage.zipUrl).toMatch(/^\/api\/library\/recordings\/.+\/private\.zip\?t=/);
  });

  it('the ZIP link opens only the owner private recordings', async () => {
    const storage = await Q.myRecordingStorage(null, {}, ctx('teacher'));
    const token = new URL(`https://x${storage.zipUrl}`).searchParams.get('t');
    const entries = await privateRecordingZipEntries(prisma, users.teacher.id, token);
    expect(entries!.map((entry) => entry.name.split('/')[1]).sort()).toEqual(['001 Grace binned', '002 Grace old', '003 Grace mid', '004 Grace new', '005 Grace pending']);
    expect(await privateRecordingZipEntries(prisma, users.other.id, token)).toBeNull();
    expect(await privateRecordingZipEntries(prisma, users.teacher.id, 'nope')).toBeNull();
  });

  it('nothing happens while the plan runs', async () => {
    await runStorageGrace(prisma, T0);
    expect(await outbox()).toHaveLength(0);
  });

  it('when the plan ends above the space: uploads blocked, first e-mail on day 0', async () => {
    await (prisma as any).storageSubscription.update({ where: { userId: users.teacher.id }, data: { status: 'canceled', currentPeriodEnd: new Date(T0.getTime() - 1000) } });
    expect((await storageAccount(prisma, users.teacher)).limitBytes).toBe(3000);
    await runStorageGrace(prisma, T0);
    expect(await plan()).toMatchObject({ overQuotaSince: T0, graceReminders: 1 });
    const mails = await outbox();
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toBe('Your recording space: action needed by 20 January 2027');
    const storage = await Q.myRecordingStorage(null, {}, ctx('teacher'));
    expect(storage.grace).toMatchObject({ overBytes: 3500, deleteOn: new Date(T0.getTime() + 10 * DAY).toISOString() });
    expect(storage.plan.active).toBe(false);
  });

  it('runs again the same day send nothing; day 5 and day 9 remind once each', async () => {
    await runStorageGrace(prisma, new Date(T0.getTime() + 3600_000));
    expect(await outbox()).toHaveLength(1);
    await runStorageGrace(prisma, new Date(T0.getTime() + 5 * DAY));
    await runStorageGrace(prisma, new Date(T0.getTime() + 5 * DAY + 3600_000));
    expect(await outbox()).toHaveLength(2);
    await runStorageGrace(prisma, new Date(T0.getTime() + 9 * DAY));
    const mails = await outbox();
    expect(mails).toHaveLength(3);
    expect(mails[2].subject).toBe('Last reminder: private recordings will be deleted on 20 January 2027');
    expect(await left()).toHaveLength(6);
  });

  it('day 10: deletes the binned one first, then newest first, pending last, until it fits', async () => {
    await runStorageGrace(prisma, new Date(T0.getTime() + 10 * DAY));
    // 6,500 used, 3,000 allowed: binned (800) -> 5,700, new (2,000) -> 3,700, mid (1,500) -> 2,200.
    expect(await left()).toEqual(['Grace old', 'Grace pending', 'Grace pub']);
    expect((await storageAccount(prisma, users.teacher)).usedBytes).toBe(2200);
    expect(await plan()).toMatchObject({ overQuotaSince: null, graceReminders: 0 });
    const mails = await outbox();
    expect(mails).toHaveLength(4);
    expect(mails[3].subject).toBe('3 private recordings deleted');
    expect(mails[3].html).toContain('Grace new');
    // The other teacher is untouched.
    expect(await prisma.libraryItem.count({ where: { id: items.others } })).toBe(1);
  });

  it('a grace period ends when usage fits again', async () => {
    await (prisma as any).storageSubscription.update({ where: { userId: users.teacher.id }, data: { overQuotaSince: T0, graceReminders: 1 } });
    await runStorageGrace(prisma, new Date(T0.getTime() + 11 * DAY));
    expect(await plan()).toMatchObject({ overQuotaSince: null, graceReminders: 0 });
  });
});
