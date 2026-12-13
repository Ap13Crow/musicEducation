import { expect, test } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// On a post or article the + adds a comment: coloured for anyone signed in,
// greyed out only for visitors. Post pages render on the server from the
// API, so this runs against a full local stack with a published post:
// BLOG_POST_PATH=/blog/<slug>. Skipped otherwise.
const POST = process.env.BLOG_POST_PATH;
test.skip(!POST, 'needs BLOG_POST_PATH and a running API');

test('the + on a post is greyed out for visitors only', async ({ page }) => {
  await page.goto(POST!);
  const button = page.getByTestId('blog-add');
  await expect(button).toHaveAttribute('data-enabled', 'false');
  await button.click({ force: true });
  await expect(page.getByTestId('blog-add-hint')).toContainText('Log in to comment');
});

for (const role of ['STUDENT', 'TEACHER']) {
  test(`the + on a post jumps to the comment box for ${role.toLowerCase()}s`, async ({ page, context }) => {
    await signInAs(context, { roles: [role] });
    await page.goto(POST!);
    const button = page.getByTestId('blog-add');
    await expect(button).toHaveAttribute('data-enabled', 'true');
    await button.click();
    await expect(page).toHaveURL(/#comments$/);
    await expect(page.getByTestId('blog-comments')).toBeInViewport();
  });
}
