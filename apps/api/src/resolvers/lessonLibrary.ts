import { GraphQLError } from 'graphql';
import { requireRole } from '../middleware/auth.js';
import { requireOwnedCourse, resolveLessonAccess } from './courses.js';
import { canUseInTeaching } from '../lib/libraryRecordings.js';
import type { GraphQLContext } from '../types.js';
import { isPrivateItem } from '../lib/libraryVisibility.js';
import { enrollmentGrantsAccess } from '../lib/courseAccess.js';

// Library items and folders as lesson references. A teacher attaches pieces
// from the Library - one item, or a whole folder of their own - to a lesson
// of a course they own; enrolled students see them in the lesson (same
// access rule as the lesson's video and slides) and open them in the
// Library, where reading and listening earn library XP as usual.
// Recordings uploaded by teachers are the exception: under copyright only
// their uploader (and admins) may use them, released into the public domain
// every teacher (lib/libraryRecordings.ts canUseInTeaching).
//
// Private recordings (teacher-recordings step 4, decision 5): the course's
// teacher may build their OWN private recordings into their lessons. They
// play inside the lesson (signed media links, as for the owner) for the
// teacher, admins and enrolled students only - never in a free preview for
// visitors, never in the Library, search or for other teachers. A private
// recording that is deleted, removed from its owner's account or no longer
// the course teacher's reads as "no longer available".

const MAX_REFERENCES_PER_LESSON = 50;
const MAX_FOLDER_ITEMS = 200;
const MAX_NOTE_LENGTH = 500;

function badInput(message: string): never {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
}

async function loadOwnedLesson(prisma: any, user: any, lessonId: string) {
  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId }, include: { section: true } });
  if (!lesson) throw new GraphQLError('Lesson not found.', { extensions: { code: 'NOT_FOUND' } });
  await requireOwnedCourse(prisma, user, lesson.section.courseId);
  return lesson;
}

// Who teaches the lesson's course: an upload in a folder shows in the lesson
// only if that teacher may use it.
export async function lessonTeacher(prisma: any, lessonId: string): Promise<{ id: string; role: string } | null> {
  const lesson = await prisma.lesson.findUnique({
    where: { id: lessonId },
    select: { section: { select: { course: { select: { teacherProfile: { select: { user: { select: { id: true, role: true } } } } } } } } },
  });
  return lesson?.section?.course?.teacherProfile?.user ?? null;
}

async function loadOwnedReference(prisma: any, user: any, id: string) {
  const reference = await prisma.lessonLibraryReference.findUnique({ where: { id } });
  if (!reference) throw new GraphQLError('Reference not found.', { extensions: { code: 'NOT_FOUND' } });
  await loadOwnedLesson(prisma, user, reference.lessonId);
  return reference;
}

// Private recordings in a lesson: who may play them. The course's teacher
// and admins; otherwise an enrollment that still opens the course - also
// for a free-preview lesson, which visitors may open.
export async function canPlayPrivateInLesson(prisma: any, user: any, lessonId: string, teacher: { id: string } | null): Promise<boolean> {
  if (!user) return false;
  if (user.role === 'ADMIN' || (teacher && teacher.id === user.id)) return true;
  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId }, select: { section: { select: { course: { select: { id: true, teacherProfileId: true } } } } } });
  const course = lesson?.section?.course;
  if (!course) return false;
  const enrollment = await prisma.enrollment.findUnique({ where: { userId_courseId: { userId: user.id, courseId: course.id } } });
  return enrollmentGrantsAccess(prisma, enrollment, course);
}

// A private recording the course's teacher may put into their lessons:
// their own, still in their account.
export function teacherOwnsPrivate(teacher: { id: string } | null, item: any): boolean {
  return Boolean(teacher && item.uploadedById === teacher.id && !item.deleteAfter && !item.ownerRemovedAt);
}

// Per reference (one GraphQL request): the lesson's teacher and whether the
// viewer may play private recordings, computed once.
async function privateContext(prisma: any, user: any, reference: any) {
  if (!reference.__private) {
    reference.__private = (async () => {
      const teacher = await lessonTeacher(prisma, reference.lessonId);
      return { teacher, allowed: await canPlayPrivateInLesson(prisma, user, reference.lessonId, teacher) };
    })();
  }
  return reference.__private as Promise<{ teacher: { id: string; role: string } | null; allowed: boolean }>;
}

function cleanNote(note: unknown): string | null {
  if (typeof note !== 'string') return null;
  const trimmed = note.trim();
  if (trimmed.length > MAX_NOTE_LENGTH) badInput(`Keep the note under ${MAX_NOTE_LENGTH} characters.`);
  return trimmed || null;
}

// A folder and every folder below it (folders nest up to 8 deep).
async function folderTreeIds(prisma: any, rootId: string): Promise<string[]> {
  const ids = [rootId];
  let level = [rootId];
  for (let depth = 0; depth < 8 && level.length; depth++) {
    const children = await prisma.libraryFolder.findMany({ where: { parentId: { in: level } }, select: { id: true } });
    level = children.map((child: { id: string }) => child.id);
    ids.push(...level);
  }
  return ids;
}

export const lessonLibraryResolvers = {
  Lesson: {
    async libraryReferences(lesson: any, _: unknown, { prisma, user }: GraphQLContext) {
      const { allowed } = await resolveLessonAccess(prisma, user, lesson);
      if (!allowed) return [];
      return prisma.lessonLibraryReference.findMany({ where: { lessonId: lesson.id }, orderBy: [{ order: 'asc' }, { createdAt: 'asc' }] });
    },
  },

  LessonLibraryReference: {
    // A hidden item reads as null - the lesson shows "no longer available".
    async item(reference: any, _: unknown, { prisma, user }: GraphQLContext) {
      if (!reference.itemId) return null;
      const item = await prisma.libraryItem.findUnique({ where: { id: reference.itemId } });
      if (!item || item.hiddenAt) return null;
      if (!isPrivateItem(item)) return item;
      const { teacher, allowed } = await privateContext(prisma, user, reference);
      return allowed && teacherOwnsPrivate(teacher, item) ? item : null;
    },
    // The item plays only here (a private recording of the teacher's).
    async lessonOnly(reference: any, _: unknown, { prisma }: GraphQLContext) {
      if (!reference.itemId) return false;
      const item = await prisma.libraryItem.findUnique({ where: { id: reference.itemId }, select: { visibility: true } });
      return isPrivateItem(item);
    },
    async folder(reference: any, _: unknown, { prisma, user }: GraphQLContext) {
      if (!reference.folderId) return null;
      const folder = await prisma.libraryFolder.findUnique({ where: { id: reference.folderId }, select: { id: true, name: true } });
      if (!folder) return null;
      const ids = await folderTreeIds(prisma, folder.id);
      // The teacher's own private recordings in the folder count too (for
      // those who may play them).
      const { teacher, allowed } = await privateContext(prisma, user, reference);
      const entries = await prisma.libraryFolderItem.findMany({
        where: {
          folderId: { in: ids },
          item: allowed && teacher
            ? { hiddenAt: null, OR: [{ visibility: 'PUBLIC' }, { uploadedById: teacher.id, deleteAfter: null, ownerRemovedAt: null }] }
            : { hiddenAt: null, visibility: 'PUBLIC' },
        },
        include: { item: true },
        orderBy: { addedAt: 'asc' },
        take: MAX_FOLDER_ITEMS,
      });
      const seen = new Set<string>();
      const items = entries
        .map((entry: any) => entry.item)
        .filter((item: any) => !seen.has(item.id) && seen.add(item.id))
        .filter((item: any) => (isPrivateItem(item) ? teacherOwnsPrivate(teacher, item) : item.source !== 'UPLOAD' || canUseInTeaching(teacher, item)));
      return { id: folder.id, name: folder.name, items };
    },
  },

  Mutation: {
    async addLessonLibraryReference(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      const { lessonId, itemId, folderId } = input ?? {};
      if (Boolean(itemId) === Boolean(folderId)) badInput('Choose either a Library item or a folder.');
      await loadOwnedLesson(prisma, user, lessonId);
      const note = cleanNote(input.note);

      if (itemId) {
        const item = await prisma.libraryItem.findUnique({
          where: { id: itemId },
          select: { hiddenAt: true, visibility: true, source: true, uploadedById: true, isPublicDomainWork: true, deleteAfter: true, ownerRemovedAt: true },
        });
        if (!item || item.hiddenAt) throw new GraphQLError('Library item not found.', { extensions: { code: 'NOT_FOUND' } });
        if (isPrivateItem(item)) {
          // Only the course teacher's own private recordings - and only into
          // their own course (an admin editing another teacher's course
          // cannot put anyone's private recording there).
          const teacher = await lessonTeacher(prisma, lessonId);
          if (!teacherOwnsPrivate(teacher, item) || (user!.role !== 'ADMIN' && item.uploadedById !== user!.id)) {
            throw new GraphQLError('Library item not found.', { extensions: { code: 'NOT_FOUND' } });
          }
        } else if (!canUseInTeaching(user, item)) {
          throw new GraphQLError('This recording is under another teacher’s copyright - you can recommend its link to students, but not build it into your course.', {
            extensions: { code: 'FORBIDDEN' },
          });
        }
      } else {
        const folder = await prisma.libraryFolder.findUnique({ where: { id: folderId }, select: { ownerId: true } });
        // Your own folders only - another user's folder isn't yours to share.
        if (!folder || (folder.ownerId !== user!.id && user!.role !== 'ADMIN')) {
          throw new GraphQLError('Folder not found.', { extensions: { code: 'NOT_FOUND' } });
        }
      }

      // Already attached: keep it, just update the note if one was given.
      const existing = await prisma.lessonLibraryReference.findFirst({ where: { lessonId, ...(itemId ? { itemId } : { folderId }) } });
      if (existing) {
        return note === null ? existing : prisma.lessonLibraryReference.update({ where: { id: existing.id }, data: { note } });
      }
      const count = await prisma.lessonLibraryReference.count({ where: { lessonId } });
      if (count >= MAX_REFERENCES_PER_LESSON) badInput(`A lesson can have at most ${MAX_REFERENCES_PER_LESSON} Library references.`);
      return prisma.lessonLibraryReference.create({
        data: { lessonId, itemId: itemId ?? null, folderId: folderId ?? null, note, order: count },
      });
    },

    async updateLessonLibraryReference(_: unknown, { id, note }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      await loadOwnedReference(prisma, user, id);
      return prisma.lessonLibraryReference.update({ where: { id }, data: { note: cleanNote(note) } });
    },

    async removeLessonLibraryReference(_: unknown, { id }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      await loadOwnedReference(prisma, user, id);
      await prisma.lessonLibraryReference.delete({ where: { id } });
      return true;
    },

    async reorderLessonLibraryReferences(_: unknown, { lessonId, ids }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      await loadOwnedLesson(prisma, user, lessonId);
      const current = await prisma.lessonLibraryReference.findMany({ where: { lessonId }, select: { id: true } });
      const known = new Set(current.map((row: { id: string }) => row.id));
      if (ids.length !== known.size || !ids.every((id: string) => known.has(id))) badInput('List every reference of the lesson exactly once.');
      await prisma.$transaction(ids.map((id: string, order: number) => prisma.lessonLibraryReference.update({ where: { id }, data: { order } })));
      return prisma.lessonLibraryReference.findMany({ where: { lessonId }, orderBy: { order: 'asc' } });
    },
  },
};
