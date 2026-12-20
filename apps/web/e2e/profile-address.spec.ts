import { expect, test } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// The account's own postal address in the profile (2026-12-20): private,
// first and last name separately.
test('a customer saves and deletes their postal address in the profile', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  const sent: any[] = [];
  let saved: any = null;
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    let data: Record<string, unknown> = {};
    if (op === 'MyPostalAddress') data = { myPostalAddress: saved };
    else if (op === 'SaveMyPostalAddress') {
      saved = body.variables.input ? { __typename: 'PostalAddress', updatedAt: '2026-12-20T00:00:00Z', ...body.variables.input } : null;
      data = { saveMyPostalAddress: saved };
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
  await page.goto('/profile');
  const card = page.getByTestId('postal-address-card');
  await card.getByRole('button', { name: 'Add your address' }).click();
  await card.getByLabel('First name').fill('Heidi');
  await card.getByLabel('Last name').fill('Muster');
  await card.getByLabel('Street and number').fill('Bahnhofstrasse 1');
  await card.getByLabel('Postal code').fill('8001');
  await card.getByLabel('City').fill('Zürich');
  await card.getByRole('button', { name: 'Save address' }).click();
  await expect(card.getByRole('status')).toHaveText('Address saved.');
  expect(sent.find((body) => body.operationName === 'SaveMyPostalAddress').variables.input).toMatchObject({ firstName: 'Heidi', lastName: 'Muster', street1: 'Bahnhofstrasse 1', postalCode: '8001', city: 'Zürich', country: 'CH', company: null, phone: null });
  await expect(card.getByTestId('postal-address')).toContainText('Heidi Muster');
  await card.getByRole('button', { name: 'Delete' }).click();
  await expect(card.getByRole('button', { name: 'Add your address' })).toBeVisible();
});
