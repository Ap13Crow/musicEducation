// Teachers' own recordings, slice 2 (docs/plans/teacher-recordings.md),
// against a real PostgreSQL with every migration applied: publishing with
// the copyright check and admin approval (also digitised records), and
// deleting your own recordings with 30 days to restore them. Runs only
// with TEST_DATABASE_URL set.

import { PrismaClient } from '@my-music-coach/database';
import { libraryRecordingResolvers } from '../resolvers/libraryRecordings';
import { libraryResolvers } from '../resolvers/library';
import { purgeDueRecordings } from '../lib/recordingDeletion';
import { storageAccount } from '../lib/recordingStorage';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;

suite('Publishing and deleting your own recordings (database)', () => {
  let prisma: PrismaClient;
  const users: Record<string, { id: string; role: string }> = {};
  const Q = libraryRecordingResolvers.Query as any;
  const M = libraryRecordingResolvers.Mutation as any;
  const F = libraryRecordingResolvers.LibraryItem as any;
  const ctx = (who: string) => ({ prisma, user: users[who] } as any);
  const sha = (name: string) => `rel${name}`.padEnd(64, '0');
  const items: Record<string, string> = {};
  const OWN = { basis: 'OWN', copyright: 'PROTECTED', rightsHolder: 'Anna Muster', rightsConfirmed: true };

  async function recording(key: string, owner: string, visibility: string, file: string, extra: Record<string, unknown> = {}) {
    await prisma.libraryMediaObject.upsert({ where: { sha256: sha(file) }, create: { sha256: sha(file), contentType: 'audio/mpeg', size: 1000 }, update: {} });
    const item = await prisma.libraryItem.create({
      data: {
        source: 'UPLOAD', ark: `release-test-${key}`, category: 'AUDIO_RECORDING', title: `Recording ${key}`, permalink: '', date: '2026',
        uploadedById: users[owner].id, visibility,
        media: { create: [{ kind: 'FILE', position: 0, sha256: sha(file), sourceUrl: `/test/${file}` }] },
        ...extra,
      } as any,
    });
    items[key] = item.id;
  }
  const item = (key: string) => prisma.libraryItem.findUnique({ where: { id: items[key] } }) as Promise<any>;
  const mails = (subject: string) => prisma.mailOutboxMessage.count({ where: { kind: 'LIBRARY' as any, subject: { contains: subject } } });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    for (const [key, role] of [['teacher', 'TEACHER'], ['student', 'STUDENT'], ['admin', 'ADMIN']] as const) {
      const row = await prisma.user.create({ data: { email: `${key}@release.test`, role, profile: { create: { displayName: `Release ${key}` } } } as any });
      users[key] = { id: row.id, role };
    }
    await recording('mine', 'teacher', 'PRIVATE', 'a');
    await recording('caruso', 'student', 'PRIVATE', 'b');
    await recording('modern', 'student', 'PRIVATE', 'c');
    await recording('adminOwn', 'admin', 'PRIVATE', 'd');
    await recording('toDelete', 'teacher', 'PRIVATE', 'e');
    await recording('shared', 'teacher', 'PRIVATE', 'a');
    await recording('published', 'teacher', 'PUBLIC', 'f', { rightsGrant: '[old] grant', rightsGrantedAt: new Date() });
  });

  afterAll(async () => {
    await prisma.libraryItem.deleteMany({ where: { ark: { startsWith: 'release-test-' } } });
    await prisma.libraryMediaObject.deleteMany({ where: { sha256: { in: ['a', 'b', 'c', 'd', 'e', 'f'].map(sha) } } });
    await prisma.mailOutboxMessage.deleteMany({ where: { kind: 'LIBRARY' as any } });
    await prisma?.$disconnect();
  });

  it('gives the form the limits and the grant', async () => {
    const rules = await Q.recordingReleaseRules(null, {}, ctx('teacher'));
    expect(rules.latestPublishedYear).toBeLessThanOrEqual(1925);
    expect(rules.rightsGrant).toContain('I can remove the recording from my account, but it stays in the Library');
  });

  it('a teacher asks to publish: pending, still counting, waiting for an admin', async () => {
    expect(await F.canRequestRelease(await item('mine'), {}, ctx('teacher'))).toBe(true);
    await expect(M.requestRecordingRelease(null, { itemId: items.mine, input: { ...OWN, rightsConfirmed: false } }, ctx('teacher'))).rejects.toThrow('confirm the rights grant');
    await expect(M.requestRecordingRelease(null, { itemId: items.mine, input: OWN }, ctx('student'))).rejects.toThrow('not found');
    const pending = await M.requestRecordingRelease(null, { itemId: items.mine, input: OWN }, ctx('teacher'));
    expect(pending.visibility).toBe('RELEASE_PENDING');
    await expect(M.requestRecordingRelease(null, { itemId: items.mine, input: OWN }, ctx('teacher'))).rejects.toThrow('already waiting');
    const account = await storageAccount(prisma, users.teacher);
    expect(account.usedBytes).toBe(2000); // a (mine + shared, once) + e
    const queue = await Q.adminRecordingReleaseRequests(null, {}, ctx('admin'));
    expect(queue.map((request: any) => request.itemId)).toContain(items.mine);
    await expect(Q.adminRecordingReleaseRequests(null, {}, ctx('teacher'))).rejects.toThrow();
  });

  it('an admin approves: public under the grant, the owner is e-mailed', async () => {
    const [request] = (await Q.adminRecordingReleaseRequests(null, {}, ctx('admin'))).filter((row: any) => row.itemId === items.mine);
    await expect(M.decideRecordingRelease(null, { id: request.id, approve: true }, ctx('teacher'))).rejects.toThrow();
    const decided = await M.decideRecordingRelease(null, { id: request.id, approve: true }, ctx('admin'));
    expect(decided.status).toBe('APPROVED');
    const published = await item('mine');
    expect(published).toMatchObject({ visibility: 'PUBLIC', isPublicDomainWork: false, rightsHolder: 'Anna Muster', license: 'All rights reserved - used by mymusic.coach with permission' });
    expect(published.rightsGrant).toContain('[2026-12-13.1]');
    expect(await mails('Published: Recording mine')).toBe(1);
    await expect(M.decideRecordingRelease(null, { id: request.id, approve: false, reason: 'again' }, ctx('admin'))).rejects.toThrow('already been decided');
  });

  it('a digitised 1912 record of Verdi passes the rule; a 1958 one is refused with the reason', async () => {
    await expect(M.requestRecordingRelease(null, {
      itemId: items.modern,
      input: { basis: 'HISTORIC', firstPublishedYear: 1958, composers: [{ name: 'Verdi', deathYear: 1901 }], copyright: 'PUBLIC_DOMAIN', rightsConfirmed: true },
    }, ctx('student'))).rejects.toThrow('only their rights holders can publish them');
    expect((await item('modern')).visibility).toBe('PRIVATE');
    const pending = await M.requestRecordingRelease(null, {
      itemId: items.caruso,
      input: { basis: 'HISTORIC', firstPublishedYear: 1912, composers: [{ name: 'Verdi', deathYear: 1901 }], copyright: 'PUBLIC_DOMAIN', rightsConfirmed: true },
    }, ctx('student'));
    expect(pending.visibility).toBe('RELEASE_PENDING');
  });

  it('an admin rejects with a reason: private again, the owner reads why', async () => {
    const [request] = (await Q.adminRecordingReleaseRequests(null, {}, ctx('admin'))).filter((row: any) => row.itemId === items.caruso);
    await expect(M.decideRecordingRelease(null, { id: request.id, approve: false, reason: '' }, ctx('admin'))).rejects.toThrow('Give the reason');
    await M.decideRecordingRelease(null, { id: request.id, approve: false, reason: 'The label shows 1932, not 1912.' }, ctx('admin'));
    expect((await item('caruso')).visibility).toBe('PRIVATE');
    const outbox = await prisma.mailOutboxMessage.findFirst({ where: { subject: { contains: 'Not published: Recording caruso' } } });
    expect(outbox?.html).toContain('The label shows 1932, not 1912.');
    expect(outbox?.html).toContain('/library?view=mine');
    const latest = await F.releaseRequest(await item('caruso'), {}, ctx('student'));
    expect(latest).toMatchObject({ status: 'REJECTED', reason: 'The label shows 1932, not 1912.' });
  });

  it('admins publish their own recordings directly', async () => {
    const published = await M.requestRecordingRelease(null, { itemId: items.adminOwn, input: { ...OWN, copyright: 'PUBLIC_DOMAIN' } }, ctx('admin'));
    expect(published).toMatchObject({ visibility: 'PUBLIC', isPublicDomainWork: true, license: 'Public Domain' });
  });

  it('deleting a private recording: gone from the lists, restorable, e-mailed', async () => {
    const deleted = await M.deleteMyRecording(null, { id: items.toDelete }, ctx('teacher'));
    const days = (deleted.deleteAfter.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
    expect((await Q.myLibraryRecordings(null, {}, ctx('teacher'))).map((row: any) => row.id)).not.toContain(items.toDelete);
    expect((await Q.myDeletedRecordings(null, {}, ctx('teacher'))).map((row: any) => row.id)).toEqual([items.toDelete]);
    expect(await (libraryResolvers.Query as any).libraryItem(null, { id: items.toDelete }, ctx('teacher'))).toBeNull();
    expect(await mails('Deleted: Recording toDelete')).toBe(1);
    // Twice is the same deletion, not a new date.
    const again = await M.deleteMyRecording(null, { id: items.toDelete }, ctx('teacher'));
    expect(again.deleteAfter).toEqual(deleted.deleteAfter);
    await M.restoreMyRecording(null, { id: items.toDelete }, ctx('teacher'));
    expect((await item('toDelete')).deleteAfter).toBeNull();
    expect((await Q.myDeletedRecordings(null, {}, ctx('teacher')))).toEqual([]);
  });

  it('after 30 days: a private recording is deleted with its files; a shared file stays', async () => {
    await M.deleteMyRecording(null, { id: items.toDelete }, ctx('teacher'));
    await M.deleteMyRecording(null, { id: items.shared }, ctx('teacher'));
    // Not yet due.
    expect(await purgeDueRecordings(prisma)).toEqual({ deleted: 0, removedFromAccount: 0 });
    const later = new Date(Date.now() + 31 * 86_400_000);
    expect(await purgeDueRecordings(prisma, later)).toEqual({ deleted: 2, removedFromAccount: 0 });
    expect(await item('toDelete')).toBeNull();
    expect(await prisma.libraryMediaObject.findUnique({ where: { sha256: sha('e') } })).toBeNull();
    // File a is still used by the published recording "mine".
    expect(await prisma.libraryMediaObject.findUnique({ where: { sha256: sha('a') } })).not.toBeNull();
  });

  it('a published recording leaves the account but stays in the Library', async () => {
    expect(await F.canDeleteRecording(await item('published'), {}, ctx('teacher'))).toBe(true);
    await M.deleteMyRecording(null, { id: items.published }, ctx('teacher'));
    expect(await mails('Removed from your account: Recording published')).toBe(1);
    await purgeDueRecordings(prisma, new Date(Date.now() + 31 * 86_400_000));
    const kept = await item('published');
    expect(kept).toMatchObject({ visibility: 'PUBLIC', deleteAfter: null });
    expect(kept.ownerRemovedAt).not.toBeNull();
    expect(await (libraryResolvers.Query as any).libraryItem(null, { id: items.published }, ctx('student'))).not.toBeNull();
    expect((await Q.myLibraryRecordings(null, {}, ctx('teacher'))).map((row: any) => row.id)).not.toContain(items.published);
    expect(await F.uploadedBy(kept, {}, ctx('student'))).toBeNull();
    expect(await F.canEditRecording(kept, {}, ctx('teacher'))).toBe(false);
    await expect(M.restoreMyRecording(null, { id: items.published }, ctx('teacher'))).rejects.toThrow('not found');
  });

  it('deleting withdraws a pending request', async () => {
    await M.requestRecordingRelease(null, { itemId: items.modern, input: OWN }, ctx('student'));
    await M.deleteMyRecording(null, { id: items.modern }, ctx('student'));
    expect((await item('modern')).visibility).toBe('PRIVATE');
    const latest = await F.releaseRequest(await item('modern'), {}, ctx('student'));
    expect(latest.status).toBe('WITHDRAWN');
  });
});
