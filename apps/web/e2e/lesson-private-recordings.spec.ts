import { expect, test, type Page } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// Teachers' own recordings, step 4: in the course builder the teacher's
// private recordings are offered for lessons (marked as playing only for
// enrolled students) and attached like any Library piece. The student side
// - signed playback in the lesson, never for visitors - is checked against
// the database (apps/api privateLessonRecordings.db.test.ts): the learn page
// loads nothing without the live API, which this suite runs without.

const COURSE = {
  __typename: 'Course',
  id: 'course-1', slug: 'piano-basics', title: 'Piano basics', description: 'Basics', shortSummary: null, level: 'BEGINNER', price: 0, currency: 'CHF', isFreeTier: true,
  language: 'en', instruments: ['Piano'], musicStyles: [], thumbnailUrl: null, status: 'PUBLISHED',
  sections: [{
    __typename: 'CourseSection', id: 's1', title: 'Start', order: 0,
    lessons: [{
      __typename: 'Lesson', id: 'l1', title: 'Listening', description: null, videoUrl: null, contentType: 'TEXT', durationMin: 5, isFreePreview: false, order: 0, xpReward: 10,
      feedbackMode: null, sourceUrl: null, attribution: null, quizQuestions: [], slides: [],
      libraryReferences: [{ __typename: 'LessonLibraryReference', id: 'ref-1', note: null, order: 0, lessonOnly: true, folder: null, item: { __typename: 'LibraryItem', id: 'rec-private', title: 'My Chopin nocturne', creator: 'Private recording', source: 'UPLOAD' } }],
    }],
  }],
};

const RECORDINGS = [
  { __typename: 'LibraryItem', id: 'rec-private', title: 'My Chopin nocturne', creator: 'Private recording', date: null, source: 'UPLOAD', category: 'AUDIO_RECORDING', availableHere: true, canUseInTeaching: true, visibility: 'PRIVATE' },
  { __typename: 'LibraryItem', id: 'rec-scales', title: 'Scales warm-up', creator: 'Private recording', date: null, source: 'UPLOAD', category: 'AUDIO_RECORDING', availableHere: true, canUseInTeaching: true, visibility: 'PRIVATE' },
  { __typename: 'LibraryItem', id: 'rec-public', title: 'Recital 2025', creator: 'Me', date: '2025', source: 'UPLOAD', category: 'AUDIO_RECORDING', availableHere: true, canUseInTeaching: true, visibility: 'PUBLIC' },
];

async function mockApi(page: Page, sent: any[]) {
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'CourseBuilder' ? { storageConfigured: true, bnfCommercialReuseConfigured: false, course: COURSE }
        : op === 'LessonPickerMine' ? { myLibraryFolders: [], myLibraryFavorites: { __typename: 'LibraryItemConnection', nodes: [] }, teachingRecordings: RECORDINGS }
          : op === 'AddLessonLibraryReference' ? { addLessonLibraryReference: { __typename: 'LessonLibraryReference', id: 'ref-2' } }
            : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}

test('a teacher adds their own private recording to a lesson, marked as for enrolled students only', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  const sent: any[] = [];
  await mockApi(page, sent);
  await page.goto('/dashboard/teacher/courses/course-1');
  await page.getByRole('button', { name: /Library \(1\)/ }).click();

  // The attached private recording says where it plays.
  await expect(page.getByText('Private - plays only for your enrolled students').first()).toBeVisible();
  // The picker asks for the teacher's own private recordings too.
  await expect.poll(() => sent.find((body) => body?.operationName === 'LessonPickerMine')?.query ?? '').toContain('includePrivate: true');

  await page.getByRole('button', { name: 'Recordings' }).click();
  const row = page.locator('li', { hasText: 'Scales warm-up' });
  await expect(row).toContainText('private - plays only for your enrolled students');
  await expect(page.locator('li', { hasText: 'Recital 2025' })).not.toContainText('private');
  await row.getByRole('button', { name: 'Add' }).click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'AddLessonLibraryReference')?.variables?.input).toEqual({ lessonId: 'l1', itemId: 'rec-scales' });
});
