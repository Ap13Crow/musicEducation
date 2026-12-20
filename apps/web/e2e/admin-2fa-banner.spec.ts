import { expect, test, type Page } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// The banner asking admins to add a passkey shows only when Keycloak says
// they have neither a passkey nor an authenticator app (2026-12-20: it showed
// to an admin who had a passkey).
async function adminWithSecondFactor(page: Page, value: boolean | null) {
  let asked = false;
  await page.route('**/graphql', async (route) => {
    const op = route.request().postDataJSON()?.operationName;
    if (op === 'MySecondFactor') asked = true;
    const data = op === 'MySecondFactor' ? { mySecondFactor: value } : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: 'Admin Dashboard' })).toBeVisible();
  await expect.poll(() => asked).toBe(true);
}

test('no banner for an admin with a passkey', async ({ page, context }) => {
  await signInAs(context, { roles: ['ADMIN'] });
  await adminWithSecondFactor(page, true);
  await expect(page.getByTestId('admin-2fa-banner')).toHaveCount(0);
});

test('no banner when it is unknown', async ({ page, context }) => {
  await signInAs(context, { roles: ['ADMIN'] });
  await adminWithSecondFactor(page, null);
  await expect(page.getByTestId('admin-2fa-banner')).toHaveCount(0);
});

test('the banner for an admin with only a password', async ({ page, context }) => {
  await signInAs(context, { roles: ['ADMIN'] });
  await adminWithSecondFactor(page, false);
  await expect(page.getByTestId('admin-2fa-banner')).toContainText('add a passkey');
});
