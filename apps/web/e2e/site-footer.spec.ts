import { expect, test } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// One footer on every page (root layout), with the blog in it; the old empty
// Community pages lead to the blog.
for (const path of ['/', '/blog', '/courses', '/terms', '/library/digitise']) {
  test(`site footer on ${path}`, async ({ page }) => {
    await page.goto(path);
    const footer = page.getByTestId('site-footer');
    await expect(footer).toHaveCount(1);
    await expect(footer.getByRole('link', { name: 'Blog' })).toHaveAttribute('href', '/blog');
    await expect(footer.getByRole('link', { name: 'Privacy Policy' })).toBeVisible();
    await expect(footer.getByText(/^(Feed|Discussions|Community)$/)).toHaveCount(0);
  });
}

for (const path of ['/feed', '/discuss']) {
  test(`${path} leads to the blog`, async ({ page }) => {
    await page.goto(path);
    await expect(page).toHaveURL(/\/blog$/);
  });
}

// On a short page the footer sits at the bottom of the screen, not mid-page.
test('footer at the bottom of the screen on a short page', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  await page.goto('/terms');
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const box = await page.getByTestId('site-footer').boundingBox();
  if (height <= 1400) expect(Math.round(box!.y + box!.height)).toBe(1400);
});

// Signed in (user menu and "Teach with us") is the widest bar; from lg
// (1024px) the links are shown inline and must fit on one line.
for (const width of [1024, 1280]) {
  test(`top navigation with Blog fits on one line at ${width}px`, async ({ page, context }) => {
    await signInAs(context, { roles: ['STUDENT'] });
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/courses');
    const nav = page.locator('nav').first();
    const blog = nav.getByRole('link', { name: 'Blog', exact: true });
    await expect(blog).toBeVisible();
    expect((await nav.boundingBox())!.height).toBeLessThanOrEqual(65);
    const tops = await nav.getByRole('link').evaluateAll((links) => links
      .filter((link) => (link as HTMLElement).offsetParent !== null)
      .map((link) => Math.round(link.getBoundingClientRect().top + link.getBoundingClientRect().height / 2)));
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test('Blog is in the phone menu', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/courses');
  await page.locator('nav').first().getByRole('button').last().click();
  await expect(page.locator('nav').first().getByRole('link', { name: 'Blog', exact: true })).toBeVisible();
});
