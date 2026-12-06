// Unit tests for lesson quiz permission checks and grading logic (WP9).

process.env.JWT_SECRET = 'test-secret-key-for-unit-tests';

import { requireAuth, requireRole } from '../middleware/auth';
import { gradeQuiz, isAnswerCorrect } from '../lib/quizGrading';

describe('quiz authoring permission checks', () => {
  it('allows TEACHER and ADMIN to author questions', () => {
    expect(() => requireRole({ id: 'teacher-1', role: 'TEACHER' }, 'TEACHER', 'ADMIN')).not.toThrow();
    expect(() => requireRole({ id: 'admin-1', role: 'ADMIN' }, 'TEACHER', 'ADMIN')).not.toThrow();
  });

  it('denies STUDENT from authoring questions', () => {
    expect(() => requireRole({ id: 'student-1', role: 'STUDENT' }, 'TEACHER', 'ADMIN')).toThrow('FORBIDDEN');
  });
});

describe('quiz-taking permission checks', () => {
  it('allows any authenticated user to start/submit/complete an attempt', () => {
    expect(() => requireAuth({ id: 'student-1', role: 'STUDENT' })).not.toThrow();
  });

  it('denies unauthenticated callers', () => {
    expect(() => requireAuth(null)).toThrow('UNAUTHENTICATED');
  });
});

describe('quiz answer grading', () => {
  it('grades a correct single-choice answer', () => {
    expect(isAnswerCorrect(['a'], ['a'])).toBe(true);
  });

  it('grades an incorrect single-choice answer', () => {
    expect(isAnswerCorrect(['a'], ['b'])).toBe(false);
  });

  it('grades a fully-correct multiple-choice answer', () => {
    expect(isAnswerCorrect(['a', 'c'], ['a', 'c'])).toBe(true);
  });

  it('rejects a multiple-choice answer missing a correct option', () => {
    expect(isAnswerCorrect(['a', 'c'], ['a'])).toBe(false);
  });

  it('rejects a multiple-choice answer with an extra, incorrect option', () => {
    expect(isAnswerCorrect(['a', 'c'], ['a', 'c', 'd'])).toBe(false);
  });

  it('rejects an empty submission against a question with correct options', () => {
    expect(isAnswerCorrect(['a'], [])).toBe(false);
  });
});

describe('whole-quiz grading (submitQuiz)', () => {
  const questions = [
    { id: 'q1', points: 1, options: [{ id: 'a', isCorrect: true }, { id: 'b', isCorrect: false }] },
    { id: 'q2', points: 2, options: [{ id: 'c', isCorrect: true }, { id: 'd', isCorrect: true }, { id: 'e', isCorrect: false }] },
    { id: 'q3', points: 3, options: [{ id: 'f', isCorrect: false }, { id: 'g', isCorrect: true }] },
  ];

  it('grades every question in one pass and totals the score', () => {
    const r = gradeQuiz(questions, [
      { questionId: 'q1', selectedOptionIds: ['a'] },
      { questionId: 'q2', selectedOptionIds: ['d', 'c'] },
      { questionId: 'q3', selectedOptionIds: ['f'] },
    ]);
    expect(r.score).toBe(3);
    expect(r.maxScore).toBe(6);
    expect(r.answers.map((a) => a.isCorrect)).toEqual([true, true, false]);
  });

  it('scores an unanswered question 0 but still records it', () => {
    const r = gradeQuiz(questions, [{ questionId: 'q1', selectedOptionIds: ['a'] }]);
    expect(r.answers).toHaveLength(3);
    expect(r.answers[1]).toEqual({ questionId: 'q2', selectedOptionIds: [], isCorrect: false, pointsAwarded: 0 });
    expect(r.score).toBe(1);
  });

  it('ignores foreign questions and option ids from the client', () => {
    const r = gradeQuiz(questions, [
      { questionId: 'other', selectedOptionIds: ['x'] },
      { questionId: 'q3', selectedOptionIds: ['g', 'a'] },
    ]);
    expect(r.answers).toHaveLength(3);
    expect(r.answers[2]).toMatchObject({ selectedOptionIds: ['g'], isCorrect: true, pointsAwarded: 3 });
  });

  it('never awards points for an empty pick on a question without a correct option', () => {
    const r = gradeQuiz([{ id: 'q', points: 1, options: [{ id: 'z', isCorrect: false }] }], []);
    expect(r.score).toBe(0);
  });
});
