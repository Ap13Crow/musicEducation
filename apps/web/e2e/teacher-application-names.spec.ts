import { expect, test } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// User decision 2026-12-20: no single "Full name" field anywhere a person's
// name is recorded - first and last name are asked separately; the public
// profile name is its own field and follows them until edited.
test('the teacher application asks first and last name separately', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  await page.route('**/graphql', async (route) => {
    const op = route.request().postDataJSON()?.operationName;
    const data = op === 'MyTeacherApplicationStatus' ? { me: { __typename: 'User', id: 'u1', displayName: '' }, myTeacherApplication: null } : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
  await page.goto('/become-teacher');
  await expect(page.getByText('Full name')).toHaveCount(0);
  await page.getByLabel('First name').fill('Anna');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('Enter your last name.')).toBeVisible();
  await page.getByLabel('Last name').fill('Weber');
  await expect(page.getByLabel('Name on your profile')).toHaveValue('Anna Weber');
  await page.getByLabel('Name on your profile').fill('Dr. Anna Weber');
  await page.getByLabel('First name').fill('Anna Maria');
  await expect(page.getByLabel('Name on your profile')).toHaveValue('Dr. Anna Weber');
});
