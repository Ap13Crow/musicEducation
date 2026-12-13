// Teachers' own recordings, slice 1 (docs/plans/teacher-recordings.md),
// against a real PostgreSQL with every migration applied: what counts
// towards the space, extra space from an admin, who may delete, and that
// deleting frees the stored files nothing else uses. Runs only with
// TEST_DATABASE_URL set.

import { PrismaClient } from '@my-music-coach/database';
import { libraryRecordingResolvers } from '../resolvers/libraryRecordings';
import { TEACHER_FREE_GB_KEY, StorageBudget, assertStorageLeft, freeUnusedObjects, storageAccount } from '../lib/recordingStorage';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;

suite('Recording space (database)', () => {
  let prisma: PrismaClient;
  const users: Record<string, { id: string; role: string }> = {};
  const Q = libraryRecordingResolvers.Query as any;
  const M = libraryRecordingResolvers.Mutation as any;
  const ctx = (who: string) => ({ prisma, user: users[who] } as any);
  const sha = (name: string) => name.padEnd(64, '0');
  const items: Record<string, string> = {};
  let previousFree: { value: string } | null = null;

  async function object(name: string, size: number) {
    await prisma.libraryMediaObject.create({ data: { sha256: sha(name), contentType: 'audio/mpeg', size } });
  }

  async function recording(key: string, owner: string, visibility: string, files: string[], extra: Record<string, unknown> = {}) {
    const item = await prisma.libraryItem.create({
      data: {
        source: 'UPLOAD', ark: `storage-test-${key}`, category: 'AUDIO_RECORDING', title: `Recording ${key}`, permalink: '',
        uploadedById: users[owner].id, visibility,
        media: { create: files.map((name, position) => ({ kind: 'FILE', position, sha256: sha(name), sourceUrl: `/test/${name}` })) },
        ...extra,
      } as any,
    });
    items[key] = item.id;
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    for (const [key, role] of [['teacher', 'TEACHER'], ['otherTeacher', 'TEACHER'], ['admin', 'ADMIN']] as const) {
      const row = await prisma.user.create({ data: { email: `${key}@storage.test`, role, profile: { create: { displayName: `Storage ${key}` } } } as any });
      users[key] = { id: row.id, role };
    }
    // 3,000 bytes free for teachers in this suite.
    previousFree = await prisma.adminSetting.findUnique({ where: { key: TEACHER_FREE_GB_KEY } });
    await prisma.adminSetting.upsert({ where: { key: TEACHER_FREE_GB_KEY }, create: { key: TEACHER_FREE_GB_KEY, value: '0.000003' }, update: { value: '0.000003' } } as any);
    await object('a', 1000);
    await object('b', 2000);
    await object('c', 500);
    await object('d', 700);
    await object('e', 300);
    await recording('first', 'teacher', 'PRIVATE', ['a', 'b']);
    await recording('second', 'teacher', 'RELEASE_PENDING', ['a']);
    await recording('published', 'teacher', 'PUBLIC', ['c']);
    await recording('other', 'otherTeacher', 'PRIVATE', ['d']);
  });

  afterAll(async () => {
    await prisma.libraryItem.deleteMany({ where: { ark: { startsWith: 'storage-test-' } } });
    await prisma.libraryMediaObject.deleteMany({ where: { sha256: { in: ['a', 'b', 'c', 'd', 'e'].map(sha) } } });
    if (previousFree) await prisma.adminSetting.update({ where: { key: TEACHER_FREE_GB_KEY }, data: { value: previousFree.value } });
    else await prisma.adminSetting.deleteMany({ where: { key: TEACHER_FREE_GB_KEY } });
    await prisma?.$disconnect();
  });

  it('counts private and pending uploads, each file once, and not published ones', async () => {
    const account = await storageAccount(prisma, users.teacher);
    expect(account).toMatchObject({ usedBytes: 3000, limitBytes: 3000, freeBytes: 3000, bonusBytes: 0 });
    const mine = await Q.myRecordingStorage(null, {}, ctx('teacher'));
    expect(mine.largest.map((row: any) => [row.title, row.bytes])).toEqual([['Recording first', 3000], ['Recording second', 1000]]);
    expect((await storageAccount(prisma, users.otherTeacher)).usedBytes).toBe(700);
    expect((await storageAccount(prisma, users.admin)).limitBytes).toBeNull();
  });

  it('refuses new files when the space is full, but not a file already counted', async () => {
    await expect(assertStorageLeft(prisma, users.teacher)).rejects.toThrow('Your recording space is full');
    await expect(assertStorageLeft(prisma, users.otherTeacher)).resolves.toBeUndefined();
    const budget = new StorageBudget(await storageAccount(prisma, users.teacher));
    expect(() => budget.take(sha('b'), 2000, 1)).not.toThrow();
    expect(() => budget.take(sha('new'), 1, 2)).toThrow('Your recording space is full');
  });

  it('lets an admin give extra space, audited, and lists everyone', async () => {
    await expect(M.setRecordingStorageBonus(null, { userId: users.teacher.id, gigabytes: 0.000002 }, ctx('teacher'))).rejects.toThrow();
    const row = await M.setRecordingStorageBonus(null, { userId: users.teacher.id, gigabytes: 0.000002, note: 'Pilot' }, ctx('admin'));
    expect(row).toMatchObject({ usedBytes: 3000, limitBytes: 5000, bonusBytes: 2000, bonusNote: 'Pilot', privateRecordings: 2 });
    await expect(assertStorageLeft(prisma, users.teacher)).resolves.toBeUndefined();
    const overview = await Q.adminRecordingStorage(null, {}, ctx('admin'));
    const mine = overview.filter((entry: any) => [users.teacher.id, users.otherTeacher.id].includes(entry.userId));
    expect(mine.map((entry: any) => entry.usedBytes)).toEqual([3000, 700]);
    const audit = await (prisma as any).adminAuditLog.findFirst({ where: { action: 'set-storage-bonus', target: users.teacher.id } });
    expect(audit.after).toEqual({ gigabytes: 0.000002, note: 'Pilot' });
    await M.setRecordingStorageBonus(null, { userId: users.teacher.id, gigabytes: 0 }, ctx('admin'));
    expect((await storageAccount(prisma, users.teacher)).bonusBytes).toBe(0);
  });

  it('lets the owner delete a private recording, never a published one or someone else’s', async () => {
    await expect(M.deleteLibraryRecording(null, { id: items.published }, ctx('teacher'))).rejects.toThrow('Only an admin can remove a published recording');
    await expect(M.deleteLibraryRecording(null, { id: items.other }, ctx('teacher'))).rejects.toThrow('Only the teacher who uploaded');
    await expect(M.deleteLibraryRecording(null, { id: items.second }, ctx('teacher'))).resolves.toBe(true);
    // File a is still used by the first recording: kept, and still counted once.
    expect(await prisma.libraryMediaObject.count({ where: { sha256: sha('a') } })).toBe(1);
    expect((await storageAccount(prisma, users.teacher)).usedBytes).toBe(3000);
  });

  it('removes stored files only when nothing refers to them any more', async () => {
    const ticket = await (prisma as any).supportTicket.create({ data: { number: `T-STORAGE-${Date.now()}`, type: 'GENERAL', subject: 'Storage test', userId: users.teacher.id, firstResponseDueAt: new Date() } });
    await (prisma as any).ticketMessage.create({ data: { ticketId: ticket.id, authorType: 'CUSTOMER', body: 'See file', attachments: [{ name: 'take.mp3', sha256: sha('d'), contentType: 'audio/mpeg', size: 700 }] } });
    await prisma.libraryItem.delete({ where: { id: items.other } });
    const deleted: string[] = [];
    const store = { bucket: 'test', send: async (command: any) => { deleted.push(command.input.Key); } };
    // a: used by a recording; d: attached to a support ticket; e: unused.
    expect(await freeUnusedObjects(prisma, [sha('a'), sha('d'), sha('e')], store)).toBe(1);
    expect(deleted).toEqual([`sha256/${sha('e').slice(0, 2)}/${sha('e')}`]);
    expect(await prisma.libraryMediaObject.count({ where: { sha256: { in: [sha('a'), sha('d'), sha('e')] } } })).toBe(2);
    // Ticket messages are append-only (support history): the ticket stays.
  });
});
