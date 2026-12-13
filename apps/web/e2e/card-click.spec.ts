import { expect, test, type Page } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// Cards open from anywhere on them, not only from their title (phones tap
// broadly): Library, courses, teachers, platform events. Buttons and other
// links inside a card keep doing their own thing.

const ITEM = {
  id: 'item-1', visibility: 'PRIVATE', source: 'UPLOAD', category: 'AUDIO_RECORDING', title: 'Etude in C', creator: 'Czerny', date: '2026',
  permalink: 'https://mymusic.coach/l/abc', thumbnailUrl: null, isPublicDomainWork: false, scoreUrl: null, pagesUrl: null, embedUrl: null,
  audioUrl: null, availableHere: true, files: [{ contentType: 'audio/mpeg' }], fromOrder: null,
};
const COURSE = {
  id: 'c1', slug: 'scales-for-beginners', title: 'Scales for beginners', shortSummary: 'Five scales in five weeks.', thumbnailUrl: null, price: 0, currency: 'CHF',
  level: 'BEGINNER', avgRating: 0, totalReviews: 0, totalEnrollments: 3, totalDurationMin: 40, instruments: ['Piano'], isFreeTier: true, language: 'en',
  translations: [], teacher: { id: 't1', headline: null, user: { displayName: 'Anna', avatarUrl: null } },
};
const TEACHER = {
  id: 'tp1', userId: 'u1', headline: 'Piano teacher', teachingBio: 'Twenty years of teaching children and adults.', hourlyRate: 80, currency: 'CHF',
  instruments: ['Piano'], specializations: [], teachingFormats: ['ONLINE'], locationCity: 'Bern', locationCountry: 'CH', isAvailable: true, yearsExperience: 20,
  publicImageUrl: null, avgRating: 0, totalReviews: 0, memberSince: '2025-01-01T00:00:00Z', distinctStudentCount: 0, publishedResourceCount: 0,
  nextBookableSlot: null, instrumentCapacities: [], user: { id: 'u1', email: 'anna@example.test', displayName: 'Anna Muster' }, certifications: [],
};
const EVENT = {
  id: 'e1', slug: 'spring-recital', title: 'Spring recital', description: null, type: 'CONCERT', format: 'IN_PERSON', city: 'Bern', country: 'CH',
  startsAt: '2027-04-01T18:00:00Z', endsAt: null, price: 20, currency: 'CHF', thumbnailUrl: null, instruments: [], musicStyles: [], skillLevels: [], recordings: [],
};
const SEARCH = { search: null };

// Taps a point of the card the way a finger does: whatever is on top there
// gets it (the card's stretched link, or a button above it).
async function tapCard(card: import('@playwright/test').Locator, x: number, y: number) {
  await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  const box = (await card.boundingBox())!;
  await card.page().mouse.click(box.x + x, box.y + y);
}

// Courses, Teachers and Events load nothing when the site is built with
// the live API off (playwright.config.ts, CI) - there is no card to tap.
// Those tests then skip; they run against builds with the live API on
// (production: npx playwright test -c prod.config.ts card-click).
async function skipWithoutLiveApi(page: Page, sent: any[], operation: string) {
  await page.waitForLoadState('networkidle');
  test.skip(!sent.some((body) => body?.operationName === operation), 'This build has the live API turned off.');
}

async function mockApi(page: Page, sent: any[] = []) {
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'MyPrivateLibraryItems' ? { myPrivateLibraryItems: { nodes: [ITEM], pageInfo: { hasNextPage: false, hasPreviousPage: false, totalCount: 1 } } }
        : op === 'MyLibraryItemStates' ? { myLibraryItemStates: [{ itemId: ITEM.id, isFavorite: false, folderIds: [] }] }
          : op === 'MyLibraryFolders' ? { myLibraryFolders: [] }
            : op === 'SetLibraryFavorite' ? { setLibraryFavorite: { itemId: ITEM.id, isFavorite: true, folderIds: [] } }
            : op === 'GetCourses' ? { courses: { nodes: [COURSE], pageInfo: { totalCount: 1, hasNextPage: false }, ...SEARCH } }
              : op === 'GetTeachers' ? { teachers: { nodes: [TEACHER], pageInfo: { totalCount: 1, hasNextPage: false }, ...SEARCH } }
                : op === 'GetEvents' ? { events: { nodes: [EVENT], ...SEARCH }, externalEvents: { nodes: [], ...SEARCH } }
                  : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}

test('a Library card opens from its picture; its buttons keep working', async ({ page, context }) => {
  const sent: any[] = [];
  await signInAs(context, { roles: ['STUDENT'] });
  await mockApi(page, sent);
  await page.goto('/library?view=mine');
  const card = page.getByTestId('library-card').first();
  // The favourite button sits on the picture: it favourites, it does not open.
  await card.getByRole('button', { name: 'Add to favorites' }).click();
  await expect.poll(() => sent.some((body) => body?.operationName === 'SetLibraryFavorite')).toBe(true);
  await expect(page).toHaveURL(/\/library\?view=mine$/);
  await tapCard(card, 30, 60);
  await expect(page).toHaveURL(/\/library\/item-1$/);
});

test('a course card opens from anywhere on it', async ({ page }) => {
  const sent: any[] = [];
  await mockApi(page, sent);
  await page.goto('/courses');
  await skipWithoutLiveApi(page, sent, 'GetCourses');
  const card = page.getByTestId('course-card').first();
  await tapCard(card, 30, 30);
  await expect(page).toHaveURL(/\/courses\/scales-for-beginners$/);
});

test('a teacher card opens from anywhere on it', async ({ page }) => {
  const sent: any[] = [];
  await mockApi(page, sent);
  await page.goto('/teachers');
  await skipWithoutLiveApi(page, sent, 'GetTeachers');
  const card = page.getByTestId('teacher-card').first();
  // On the teaching bio, which used to be plain text.
  const bio = (await card.getByText('Twenty years of teaching').boundingBox())!;
  const box = (await card.boundingBox())!;
  await tapCard(card, bio.x - box.x + 10, bio.y - box.y + 5);
  await expect(page).toHaveURL(/\/teachers\/tp1$/);
});

test('a platform event card opens the ticket shop from anywhere on it', async ({ page, context }) => {
  await context.route('https://tickets.mymusic.coach/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Tickets</title>' }));
  const sent: any[] = [];
  await mockApi(page, sent);
  await page.goto('/events');
  await skipWithoutLiveApi(page, sent, 'GetEvents');
  const card = page.getByTestId('event-card').first();
  const [shop] = await Promise.all([context.waitForEvent('page'), tapCard(card, 30, 30)]);
  expect(shop.url()).toMatch(/mymusic-coach\/?$/);
  await expect(card.getByRole('link', { name: 'Buy tickets for Spring recital' })).toBeVisible();
});

test('each card is still one link for screen readers', async ({ page }) => {
  const sent: any[] = [];
  await mockApi(page, sent);
  await page.goto('/courses');
  await skipWithoutLiveApi(page, sent, 'GetCourses');
  await expect(page.getByTestId('course-card').first().getByRole('link')).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Scales for beginners' })).toBeVisible();
});
