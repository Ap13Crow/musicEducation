import { expect, test } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// Blog slice 1: the public list renders (server-side, even with no posts),
// teachers write with a live preview and publish, students cannot write.

const POST = {
  id: 'post-1', kind: 'ARTICLE', slug: 'metronome-practice', shortId: 'abcd1234', title: 'Metronome practice', summary: null,
  excerpt: 'Start slowly.', body: '## Start slowly\n\nSet it to 60.', coverImageUrl: null, coverImageAlt: null, category: 'PRACTICE',
  categoryLabel: 'Practice', tags: ['metronome'], language: 'en', status: 'DRAFT', readingMinutes: 1, publishedAt: null,
  contentUpdatedAt: null, createdAt: '2026-12-13T10:00:00.000Z', updatedAt: '2026-12-13T10:00:00.000Z',
  url: 'https://mymusic.coach/blog/metronome-practice', shareUrl: 'https://mymusic.coach/b/abcd1234', isMine: true,
  heldReasons: [], removedReason: null,
  author: { id: 'u1', displayName: 'Helene Bruneau', imageUrl: null, isTeacher: true, teacherProfileId: 't1', headline: 'Piano teacher' },
};

test('the blog page renders on the server, also before the first post', async ({ page }) => {
  await page.goto('/blog');
  await expect(page.getByRole('heading', { name: 'Blog', level: 1 })).toBeVisible();
  await expect(page.getByTestId('blog-empty')).toBeVisible();
  await expect(page.locator('link[rel="alternate"][type="application/rss+xml"]')).toHaveAttribute('href', /\/blog\/rss\.xml$/);
});

test('a teacher writes with a live preview and publishes; the filter result is shown', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  const sent: any[] = [];
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'BlogEditorContext' ? { blogCategories: [{ id: 'PRACTICE', label: 'Practice' }, { id: 'THEORY', label: 'Theory and ear training' }] }
        : op === 'SaveBlogPost' ? { saveBlogPost: { outcome: 'SAVED', messages: [], post: POST } }
          : op === 'PublishBlogPostFromEditor' ? { publishBlogPost: { outcome: 'HELD', messages: ['Links to other websites are checked by an admin first. (my-site.ch)'], post: { ...POST, status: 'HELD' } } }
            : op === 'MyBlogPost' ? { myBlogPost: POST }
              : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });

  await page.goto('/dashboard/blog/new');
  await page.getByLabel('Title').fill('Metronome practice');
  await page.getByTestId('blog-body').fill('## Start slowly\n\nSet it to **60**. More: https://my-site.ch');
  await expect(page.getByTestId('blog-preview').getByRole('heading', { name: 'Start slowly' })).toBeVisible();
  await expect(page.getByTestId('blog-preview').locator('strong')).toHaveText('60');
  await page.getByLabel('Tags').fill('Metronome, practice');
  await page.getByTestId('blog-publish').click();
  await expect(page.getByTestId('blog-editor-message')).toContainText('an admin checks it before it appears');
  const saved = sent.find((body) => body?.operationName === 'SaveBlogPost');
  expect(saved.variables).toMatchObject({ id: null, input: { kind: 'ARTICLE', title: 'Metronome practice', category: 'PRACTICE', tags: ['Metronome', 'practice'], language: 'en' } });
  expect(sent.some((body) => body?.operationName === 'PublishBlogPostFromEditor' && body.variables.id === 'post-1')).toBe(true);
});

test('students read the blog but cannot write', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  await page.goto('/dashboard/blog');
  await expect(page.getByRole('heading', { name: 'Access restricted' })).toBeVisible();
  await page.goto('/blog');
  await expect(page.getByTestId('blog-write')).toHaveCount(0);
});
