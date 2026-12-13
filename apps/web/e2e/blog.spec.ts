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

test('admins see held and reported comments, release them and add filter rules', async ({ page, context }) => {
  await signInAs(context, { roles: ['ADMIN'] });
  const sent: any[] = [];
  const held = {
    id: 'c1', postId: 'post-1', parentId: null, body: 'Cheap lessons at https://cheap.example', status: 'HELD', createdAt: '2026-12-13T10:00:00.000Z', editedAt: null,
    heldReasons: ['Links to other websites are checked by an admin first. (cheap.example)'], removedReason: null, reportCount: 3,
    author: { id: 'u9', displayName: 'Dan' }, post: { id: 'post-1', title: 'Metronome practice', slug: 'metronome-practice' },
    reports: [{ reason: 'SPAM', createdAt: '2026-12-13T10:01:00.000Z' }, { reason: 'SPAM', createdAt: '2026-12-13T10:02:00.000Z' }, { reason: 'HATE', createdAt: '2026-12-13T10:03:00.000Z' }],
    checkDetails: ['REGEX+MODEL · LINK_UNKNOWN · cheap.example', 'REGEX+MODEL · MODEL_TOXIC · toxicity 0.91 (threshold 0.80, en)'],
  };
  const status = { enabled: true, ready: true, model: 'textdetox/xlmr-large-toxicity-classifier-v2', revision: '38ab1b77bd3f', holdThreshold: 0.8, error: null };
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> | null =
      op === 'AdminBlogHeldCount' ? { adminBlogPosts: { totalCount: 0 } }
        : op === 'AdminBlogPosts' ? { adminBlogPosts: { totalCount: 0, nodes: [] } }
          : op === 'AdminBlogCommentCounts' ? { held: { totalCount: 1 }, reported: { totalCount: 0 } }
            : op === 'AdminBlogComments' ? { adminBlogComments: { totalCount: 1, nodes: [held] } }
              : op === 'ReleaseBlogComment' ? { releaseBlogComment: { id: 'c1', status: 'VISIBLE' } }
                : op === 'AdminModerationRules' ? { adminModerationRules: [] }
                  : op === 'SaveModerationRule' ? { saveModerationRule: { id: 'r1' } }
                    : op === 'AdminModerationStatus' ? { adminModerationStatus: status }
                      : op === 'SetModerationHoldThreshold' ? { setModerationHoldThreshold: { ...status, holdThreshold: 0.7 } }
                    : null;
    if (data) await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
    else await route.continue();
  });

  await page.goto('/admin?tab=blog');
  await page.getByRole('tab', { name: /Comments/ }).click();
  const item = page.getByTestId('admin-blog-comment');
  await expect(item).toContainText('Cheap lessons at https://cheap.example');
  await expect(item).toContainText('Reported: 2× spam, 1× hate');
  await expect(item.getByRole('link', { name: 'Metronome practice' })).toHaveAttribute('href', '/blog/metronome-practice#comment-c1');
  await item.getByText('Check details').click();
  await expect(item.getByTestId('check-details')).toContainText('MODEL_TOXIC · toxicity 0.91');
  await item.getByRole('button', { name: 'Release' }).click();
  await expect(page.getByRole('status')).toContainText('Released');
  expect(sent.some((body) => body?.operationName === 'ReleaseBlogComment' && body.variables.id === 'c1')).toBe(true);

  await page.getByRole('tab', { name: 'Filter rules' }).click();
  await expect(page.getByTestId('text-analysis-state')).toHaveText('Running');
  await page.getByLabel('Hold threshold').fill('0.7');
  await page.getByTestId('text-analysis').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('text-analysis')).toContainText('Saved.');
  expect(sent.find((body) => body?.operationName === 'SetModerationHoldThreshold').variables).toEqual({ value: 0.7 });
  // The dropdowns show their whole text (no clipped options).
  for (const name of ['Rule type', 'Rule action']) {
    const fits = await page.getByLabel(name).evaluate((select: HTMLSelectElement) => {
      const probe = document.createElement('span');
      probe.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${getComputedStyle(select).font}`;
      probe.textContent = select.options[select.selectedIndex].text;
      document.body.appendChild(probe);
      const style = getComputedStyle(select);
      const room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const needed = probe.getBoundingClientRect().width;
      probe.remove();
      return needed <= room;
    });
    expect(fits, name).toBe(true);
  }
  await page.getByLabel('Pattern').fill('cheap lessons');
  await page.getByRole('button', { name: 'Add' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Rule added' })).toBeVisible();
  const saved = sent.find((body) => body?.operationName === 'SaveModerationRule');
  expect(saved.variables.input).toMatchObject({ kind: 'TEXT', pattern: 'cheap lessons', action: 'HOLD', category: 'SPAM' });
});
