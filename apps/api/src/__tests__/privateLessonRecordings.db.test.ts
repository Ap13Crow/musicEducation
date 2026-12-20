// Teachers' own recordings, step 4 (docs/plans/teacher-recordings.md,
// decision 5): a teacher builds their OWN private recordings into their
// lessons; the teacher, admins and enrolled students play them there
// through signed links - never visitors of a free preview, other teachers,
// the Library or events. Against a real PostgreSQL with every migration
// applied. Runs only with TEST_DATABASE_URL set.

import { PrismaClient } from '@my-music-coach/database';
import { lessonLibraryResolvers } from '../resolvers/lessonLibrary';
import { libraryRecordingResolvers } from '../resolvers/libraryRecordings';
import { libraryResolvers } from '../resolvers/library';
import { mediaRequestAllowed } from '../lib/libraryVisibility';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;

suite('Private recordings in lessons (database)', () => {
  let prisma: PrismaClient;
  const users: Record<string, { id: string; role: string }> = {};
  const items: Record<string, string> = {};
  const lessons: Record<string, string> = {};
  const LM = lessonLibraryResolvers.Mutation as any;
  const L = lessonLibraryResolvers.Lesson as any;
  const R = lessonLibraryResolvers.LessonLibraryReference as any;
  const RQ = libraryRecordingResolvers.Query as any;
  const RM = libraryRecordingResolvers.Mutation as any;
  const RI = (libraryRecordingResolvers as any).LibraryItem;
  const LI = (libraryResolvers as any).LibraryItem;
  const ctx = (who: string | null) => ({ prisma, user: who ? users[who] : null } as any);
  let folderId = '';
  let eventId = '';

  async function recording(key: string, owner: string, visibility: string, extra: Record<string, unknown> = {}) {
    const item = await prisma.libraryItem.create({
      data: {
        source: 'UPLOAD', ark: `lesson-private-${key}`, category: 'AUDIO_RECORDING', title: `Lesson recording ${key}`, permalink: '', creator: 'Private recording',
        uploadedById: users[owner].id, visibility, mirroredAt: new Date(),
        files: [{ label: 'Side A', sourceUrl: `/test/${key}.flac`, contentType: 'audio/flac', durationSeconds: 60 }],
        ...extra,
      } as any,
    });
    items[key] = item.id;
  }

  // Signed-in reader of a lesson's references (what the lesson player asks).
  async function lessonItems(lesson: string, who: string | null) {
    const lessonRow = await prisma.lesson.findUniqueOrThrow({ where: { id: lessons[lesson] } });
    const refs = await L.libraryReferences(lessonRow, {}, ctx(who));
    const out: Array<{ item: any; lessonOnly: boolean; folder: any }> = [];
    for (const ref of refs) {
      out.push({ item: await R.item(ref, {}, ctx(who)), lessonOnly: await R.lessonOnly(ref, {}, ctx(who)), folder: await R.folder(ref, {}, ctx(who)) });
    }
    return out;
  }
  const add = (lesson: string, itemId: string, who: string) => LM.addLessonLibraryReference(null, { input: { lessonId: lessons[lesson], itemId } }, ctx(who));

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'jwt-test';
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    for (const [key, role] of [['teacher', 'TEACHER'], ['otherTeacher', 'TEACHER'], ['student', 'STUDENT'], ['visitor', 'STUDENT'], ['admin', 'ADMIN']] as const) {
      const row = await prisma.user.create({ data: { email: `${key}@lesson-private.test`, role } as any });
      users[key] = { id: row.id, role };
    }
    for (const teacher of ['teacher', 'otherTeacher']) {
      const profile = await prisma.teacherProfile.create({ data: { userId: users[teacher].id } as any });
      const course = await prisma.course.create({ data: { slug: `lesson-private-${teacher}`, title: `Course of ${teacher}`, teacherProfileId: profile.id, status: 'PUBLISHED' } as any });
      const section = await prisma.courseSection.create({ data: { courseId: course.id, title: 'Section' } as any });
      lessons[teacher] = (await prisma.lesson.create({ data: { sectionId: section.id, title: 'Lesson' } as any })).id;
      if (teacher === 'teacher') {
        lessons.preview = (await prisma.lesson.create({ data: { sectionId: section.id, title: 'Free preview', isPreview: true } as any })).id;
        await prisma.enrollment.create({ data: { userId: users.student.id, courseId: course.id } as any });
      }
    }
    await recording('private', 'teacher', 'PRIVATE');
    await recording('pending', 'teacher', 'RELEASE_PENDING');
    await recording('public', 'teacher', 'PUBLIC');
    await recording('others', 'otherTeacher', 'PRIVATE');
    await recording('deleted', 'teacher', 'PRIVATE', { deleteAfter: new Date(Date.now() + 86_400_000) });
    const folder = await prisma.libraryFolder.create({ data: { ownerId: users.teacher.id, name: 'Lesson pieces' } });
    folderId = folder.id;
    await prisma.libraryFolderItem.createMany({ data: [{ folderId, itemId: items.public }, { folderId, itemId: items.pending }] as any });
    const event = await prisma.event.create({ data: { slug: 'lesson-private-recital', title: 'Recital', type: 'CONCERT', format: 'ONLINE', publisherId: users.teacher.id, startsAt: new Date(Date.now() + 86_400_000) } as any });
    eventId = event.id;
  });

  afterAll(async () => {
    await prisma.libraryItem.deleteMany({ where: { ark: { startsWith: 'lesson-private-' } } });
    await prisma.event.deleteMany({ where: { slug: 'lesson-private-recital' } });
    await prisma.$disconnect();
  });

  it('a teacher puts their own private recordings into their lessons - nobody else\'s, nowhere else', async () => {
    await add('teacher', items.private, 'teacher');
    await add('teacher', items.pending, 'teacher');
    await add('preview', items.private, 'teacher');
    await expect(add('teacher', items.others, 'teacher')).rejects.toThrow('Library item not found');
    await expect(add('otherTeacher', items.private, 'otherTeacher')).rejects.toThrow('Library item not found');
    // An admin may edit any course, but cannot put a teacher's private
    // recording into another teacher's course.
    await expect(add('otherTeacher', items.private, 'admin')).rejects.toThrow('Library item not found');
    await expect(add('teacher', items.deleted, 'teacher')).rejects.toThrow('Library item not found');
    await expect(RM.addEventRecording(null, { eventId, itemId: items.private }, ctx('teacher'))).rejects.toThrow('Recording not found');
  });

  it('the picker offers the teacher\'s own private recordings for lessons only', async () => {
    const forLesson = (await RQ.teachingRecordings(null, { limit: 50, includePrivate: true }, ctx('teacher'))).map((item: any) => item.id);
    expect(forLesson).toEqual(expect.arrayContaining([items.private, items.pending, items.public]));
    expect(forLesson).not.toContain(items.others);
    expect(forLesson).not.toContain(items.deleted);
    const forEvents = (await RQ.teachingRecordings(null, { limit: 50 }, ctx('teacher'))).map((item: any) => item.id);
    expect(forEvents).not.toContain(items.private);
    const privateRow = await prisma.libraryItem.findUniqueOrThrow({ where: { id: items.private } });
    expect(RI.canUseInTeaching(privateRow, {}, ctx('teacher'))).toBe(true);
    expect(RI.canUseInTeaching(privateRow, {}, ctx('otherTeacher'))).toBe(false);
    expect(RI.canUseInTeaching(privateRow, {}, ctx('admin'))).toBe(false);
    expect(await RI.lessonUseCount(privateRow, {}, ctx('teacher'))).toBe(2);
    expect(await RI.lessonUseCount(privateRow, {}, ctx('otherTeacher'))).toBeNull();
  });

  it('enrolled students play them in the lesson through signed links', async () => {
    const seen = await lessonItems('teacher', 'student');
    expect(seen.map((entry) => entry.item?.id)).toEqual([items.private, items.pending]);
    expect(seen.every((entry) => entry.lessonOnly)).toBe(true);
    const files = LI.files(seen[0].item);
    expect(files[0].url).toMatch(/\/api\/library\/items\/.+\/files\/0\.audio\?t=/);
    expect(mediaRequestAllowed(seen[0].item, new URL(files[0].url, 'https://x').searchParams.get('t'))).toBe(true);
    // The teacher and admins see them too.
    expect((await lessonItems('teacher', 'teacher')).map((entry) => entry.item?.id)).toEqual([items.private, items.pending]);
    expect((await lessonItems('teacher', 'admin')).map((entry) => entry.item?.id)).toEqual([items.private, items.pending]);
  });

  it('a free preview shows them to enrolled students only - not to visitors', async () => {
    expect((await lessonItems('preview', 'student')).map((entry) => entry.item?.id)).toEqual([items.private]);
    expect((await lessonItems('preview', 'visitor')).map((entry) => entry.item)).toEqual([null]);
    expect((await lessonItems('preview', null)).map((entry) => entry.item)).toEqual([null]);
    // A lesson that is not a preview stays closed to visitors altogether.
    expect(await lessonItems('teacher', 'visitor')).toEqual([]);
  });

  it('a folder of the teacher\'s shows their private recordings to those who may play them', async () => {
    await LM.addLessonLibraryReference(null, { input: { lessonId: lessons.preview, folderId } }, ctx('teacher'));
    const forStudent = (await lessonItems('preview', 'student')).find((entry) => entry.folder)!.folder;
    expect(forStudent.items.map((item: any) => item.id).sort()).toEqual([items.public, items.pending].sort());
    const forVisitor = (await lessonItems('preview', 'visitor')).find((entry) => entry.folder)!.folder;
    expect(forVisitor.items.map((item: any) => item.id)).toEqual([items.public]);
  });

  it('a deleted or removed recording is "no longer available" in the lesson, and back once restored', async () => {
    await prisma.libraryItem.update({ where: { id: items.private }, data: { deleteAfter: new Date(Date.now() + 86_400_000) } as any });
    expect((await lessonItems('teacher', 'student')).map((entry) => entry.item?.id ?? null)).toEqual([null, items.pending]);
    await prisma.libraryItem.update({ where: { id: items.private }, data: { deleteAfter: null } as any });
    expect((await lessonItems('teacher', 'student')).map((entry) => entry.item?.id ?? null)).toEqual([items.private, items.pending]);
    // Approved for the Library: a public item, shown as usual.
    await prisma.libraryItem.update({ where: { id: items.pending }, data: { visibility: 'PUBLIC' } as any });
    const after = await lessonItems('teacher', 'student');
    expect(after[1]).toMatchObject({ item: { id: items.pending }, lessonOnly: false });
  });
});
