process.env.JWT_SECRET = 'test-secret-key-for-unit-tests';

import { courseResolvers } from '../resolvers/courses';
import { quizResolvers } from '../resolvers/quizzes';

const owner = { id: 'teacher-1', role: 'TEACHER' } as const;
const otherTeacher = { id: 'teacher-2', role: 'TEACHER' } as const;
const admin = { id: 'admin-1', role: 'ADMIN' } as const;

function coursePrisma() {
  const findMany = jest.fn().mockResolvedValue([]);
  const count = jest.fn().mockResolvedValue(0);
  return { prisma: { course: { findMany, count } } as any, findMany, count };
}

describe('myCourses', () => {
  it('lists only the caller\'s own courses for a teacher, even with allTeachers', async () => {
    const { prisma, findMany } = coursePrisma();
    await (courseResolvers as any).Query.myCourses(null, { allTeachers: true }, { prisma, user: owner });
    expect(findMany.mock.calls[0][0].where).toEqual({ teacherProfile: { userId: 'teacher-1' } });
  });

  it('lets an admin list every teacher\'s courses', async () => {
    const { prisma, findMany } = coursePrisma();
    await (courseResolvers as any).Query.myCourses(null, { allTeachers: true }, { prisma, user: admin });
    expect(findMany.mock.calls[0][0].where).toEqual({});
  });

  it('clamps limit to 200 and page to 1', async () => {
    const { prisma, findMany } = coursePrisma();
    await (courseResolvers as any).Query.myCourses(null, { page: -3, limit: 5000 }, { prisma, user: owner });
    expect(findMany.mock.calls[0][0]).toMatchObject({ skip: 0, take: 200 });
  });
});

describe('Course.canManage', () => {
  const prisma = { teacherProfile: { findUnique: jest.fn().mockResolvedValue({ userId: 'teacher-1' }) } } as any;
  const course = { id: 'c1', teacherProfileId: 'tp-1' };
  const canManage = (user: any) => (courseResolvers as any).Course.canManage(course, {}, { prisma, user });

  it('is true for the owner and admins only', async () => {
    await expect(canManage(owner)).resolves.toBe(true);
    await expect(canManage(admin)).resolves.toBe(true);
    await expect(canManage(otherTeacher)).resolves.toBe(false);
    await expect(canManage(null)).resolves.toBe(false);
  });
});

describe('lessonAnswerKey', () => {
  function prisma() {
    return {
      lesson: { findUnique: jest.fn().mockResolvedValue({ id: 'l1', section: { courseId: 'c1' } }) },
      course: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', teacherProfile: { userId: 'teacher-1' } }) },
      quizQuestion: { findMany: jest.fn().mockResolvedValue([{ id: 'q1', options: [{ id: 'o2' }] }]) },
    } as any;
  }

  it('returns the answer key to the owning teacher', async () => {
    await expect(
      (quizResolvers as any).Query.lessonAnswerKey(null, { lessonId: 'l1' }, { prisma: prisma(), user: owner }),
    ).resolves.toEqual([{ questionId: 'q1', correctOptionIds: ['o2'] }]);
  });

  it('refuses another teacher', async () => {
    await expect(
      (quizResolvers as any).Query.lessonAnswerKey(null, { lessonId: 'l1' }, { prisma: prisma(), user: otherTeacher }),
    ).rejects.toThrow('Access denied');
  });

  it('refuses a student', async () => {
    await expect(
      (quizResolvers as any).Query.lessonAnswerKey(null, { lessonId: 'l1' }, { prisma: prisma(), user: { id: 's1', role: 'STUDENT' } }),
    ).rejects.toThrow();
  });
});
