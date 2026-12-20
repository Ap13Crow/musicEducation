import { expect, test, type Page } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// Storage plans (docs/plans/teacher-recordings.md step 3): teachers buy more
// space for private recordings in their currency, change or cancel it; when
// a plan has ended above the space, the grace period shows with the date and
// the ZIP download; admins set plans, prices and the on-sale switch.

const GB = 1_000_000_000;
const PRICES: Record<string, number[]> = { CHF: [500, 1000, 1500, 2000], EUR: [500, 1100, 1600, 2100], USD: [600, 1100, 1700, 2300], GBP: [500, 900, 1400, 1800] };
const offer = (currency: string, onSale = true) => ({
  onSale,
  currency,
  plans: [20, 50, 100, 200].map((gigabytes, index) => ({ id: `S${gigabytes}`, gigabytes, currency, amountCents: PRICES[currency][index] })),
});
const base = { usedBytes: 3_200_000_000, limitBytes: 5 * GB, freeBytes: 5 * GB, bonusBytes: 0, planBytes: 0, zipUrl: '/api/library/recordings/t1/private.zip?t=1.sig', largest: [], plan: null, grace: null };
const activePlan = { plan: 'S20', gigabytes: 20, currency: 'EUR', amountCents: 500, status: 'active', active: true, currentPeriodEnd: '2027-01-20T10:00:00Z', cancelAtPeriodEnd: false };

async function mockApi(page: Page, storage: Record<string, unknown>, sent: any[], options: { onSale?: boolean } = {}) {
  let current = storage;
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    let data: Record<string, unknown> = {};
    if (op === 'MyLibraryRecordings') data = { myLibraryRecordings: [], recordingReleaseRules: { latestPublishedYear: 1925, latestComposerDeathYear: 1955, rightsGrant: 'x' }, storageConfigured: true, myRecordingStorage: current };
    else if (op === 'StoragePlanOffer') data = { storagePlanOffer: offer(body.variables.currency, options.onSale ?? true) };
    else if (op === 'StartStoragePlanCheckout') data = { startStoragePlanCheckout: { checkoutUrl: '/stripe-checkout-test' } };
    else if (op === 'ChangeStoragePlan') {
      current = { ...current, planBytes: 50 * GB, limitBytes: 55 * GB, plan: { ...activePlan, plan: 'S50', gigabytes: 50, amountCents: 1100 } };
      data = { changeStoragePlan: current };
    } else if (op === 'SetStoragePlanAutoRenew') {
      current = { ...current, plan: { ...(current.plan as any), cancelAtPeriodEnd: !body.variables.autoRenew } };
      data = { setStoragePlanAutoRenew: current };
    } else if (op === 'ConfirmStoragePlanCheckout') {
      current = { ...current, planBytes: 20 * GB, limitBytes: 25 * GB, plan: activePlan };
      data = { confirmStoragePlanCheckout: { usedBytes: 1 } };
    } else if (op === 'MyDeletedRecordings') data = { myDeletedRecordings: [] };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}

test('a teacher sees the plans in their currency and goes to Stripe', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  const sent: any[] = [];
  await mockApi(page, base, sent);
  await page.route('**/stripe-checkout-test', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Stripe</p>' }));
  await page.goto('/dashboard/teacher/recordings');
  const panel = page.getByTestId('storage-plans');
  await expect(panel).toContainText('More space for private recordings');
  await page.getByTestId('storage-currency').selectOption('EUR');
  await expect(panel.getByTestId('storage-plan')).toHaveCount(4);
  await expect(panel.getByTestId('storage-plan').first()).toContainText('+20 GB');
  await expect(panel.getByTestId('storage-plan').first()).toContainText('25 GB in all');
  await expect(panel.getByTestId('storage-plan').first()).toContainText('5 € a month');
  await page.getByTestId('storage-currency').selectOption('USD');
  await expect(panel.getByTestId('storage-plan').nth(2)).toContainText('$17 a month');
  await panel.getByTestId('storage-plan').nth(1).getByRole('button', { name: 'Choose' }).click();
  await expect(page).toHaveURL(/stripe-checkout-test/);
  expect(sent.find((body) => body.operationName === 'StartStoragePlanCheckout').variables).toEqual({ planId: 'S50', currency: 'USD' });
});

test('nothing is offered while plans are not on sale', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, base, [], { onSale: false });
  await page.goto('/dashboard/teacher/recordings');
  await expect(page.getByTestId('recording-space-used')).toBeVisible();
  await expect(page.getByTestId('storage-plans')).toHaveCount(0);
});

test('back from Stripe the plan is confirmed and shown', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  const sent: any[] = [];
  await mockApi(page, base, sent);
  await page.goto('/dashboard/teacher/recordings?space=added&session_id=cs_test_123');
  await expect(page.getByTestId('storage-plan-note')).toHaveText('Thank you - your extra space is ready.');
  await expect(page).toHaveURL(/\/dashboard\/teacher\/recordings$/);
  expect(sent.find((body) => body.operationName === 'ConfirmStoragePlanCheckout').variables).toEqual({ sessionId: 'cs_test_123' });
  await expect(page.getByTestId('recording-space-used')).toHaveText('3.2 GB of 25 GB used');
  await expect(page.getByTestId('storage-plan-current')).toContainText('+20 GB');
  await expect(page.getByTestId('storage-plan-current')).toContainText('renews on');
});

test('a teacher changes the plan, cancels it and keeps it after all', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  const sent: any[] = [];
  await mockApi(page, { ...base, usedBytes: 9 * GB, planBytes: 20 * GB, limitBytes: 25 * GB, plan: activePlan }, sent);
  await page.goto('/dashboard/teacher/recordings');
  const panel = page.getByTestId('storage-plans');
  await expect(panel).toContainText('Your storage plan');
  await expect(page.getByTestId('recording-space')).toContainText('Includes 20 GB from your storage plan.');
  // The running plan's currency, no currency choice.
  await expect(page.getByTestId('storage-currency')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Change plan' }).click();
  await expect(panel.getByTestId('storage-plan')).toHaveCount(3);
  await panel.getByTestId('storage-plan').first().getByRole('button', { name: 'Switch' }).click();
  await expect(panel).toContainText('Your plan is now +50 GB');
  await expect(page.getByTestId('storage-plan-current')).toContainText('+50 GB');
  await panel.getByRole('button', { name: 'Cancel plan' }).click();
  await expect(page.getByTestId('storage-plan-current')).toContainText('ends on');
  // 9 GB stored, 5 GB free: warned before the plan ends.
  await expect(panel).toContainText('4 GB above your free');
  await panel.getByRole('button', { name: 'Keep my plan' }).click();
  await expect(page.getByTestId('storage-plan-current')).toContainText('renews on');
  expect(sent.filter((body) => body.operationName === 'SetStoragePlanAutoRenew').map((body) => body.variables.autoRenew)).toEqual([false, true]);
});

test('a plan that ended above the space shows the grace period and the ZIP', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, {
    ...base,
    usedBytes: 8 * GB,
    plan: { ...activePlan, active: false, status: 'canceled', cancelAtPeriodEnd: true },
    grace: { overQuotaSince: '2027-01-20T10:00:00Z', deleteOn: '2027-01-30T10:00:00Z', overBytes: 3 * GB },
  }, []);
  await page.goto('/dashboard/teacher/recordings');
  const grace = page.getByTestId('storage-grace');
  await expect(grace).toContainText('3 GB above your space');
  await expect(grace).toContainText(/January 30, 2027|30 January 2027/);
  await expect(page.getByTestId('recordings-zip')).toHaveAttribute('href', '/api/library/recordings/t1/private.zip?t=1.sig');
  // Buying again is offered.
  await expect(page.getByTestId('storage-plans')).toContainText('More space for private recordings');
});

test('the plans fit a phone', async ({ page, context }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, base, []);
  await page.goto('/dashboard/teacher/recordings');
  await expect(page.getByTestId('storage-plan')).toHaveCount(4);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test('admins set plans and prices and put them on sale', async ({ page, context }) => {
  await signInAs(context, { roles: ['ADMIN'] });
  const sent: any[] = [];
  const plans = (list: Array<{ id: string; gigabytes: number; priceChf: number }>, onSale: boolean) => ({
    onSale,
    plans: list.map((plan) => ({ ...plan, prices: [{ currency: 'CHF', amountCents: plan.priceChf * 100 }, { currency: 'EUR', amountCents: plan.priceChf * 100 }] })),
  });
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'AdminStoragePlans' ? { adminStoragePlans: plans([{ id: 'S20', gigabytes: 20, priceChf: 5 }, { id: 'S50', gigabytes: 50, priceChf: 10 }], false) }
        : op === 'UpdateStoragePlans' ? { updateStoragePlans: plans(body.variables.plans, body.variables.onSale) }
          : op === 'AdminRecordingStorage' ? { adminRecordingStorage: [] }
            : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
  await page.goto('/admin?tab=library');
  const card = page.getByTestId('admin-storage-plans');
  await expect(card).toContainText('Not on sale');
  await expect(card.getByTestId('admin-storage-plan-row')).toHaveCount(2);
  await card.getByLabel('CHF per month').nth(1).fill('12');
  await card.getByTestId('storage-plans-on-sale').check();
  await card.getByRole('button', { name: 'Save plans' }).click();
  await expect(card.getByRole('status')).toHaveText('Saved.');
  expect(sent.find((body) => body.operationName === 'UpdateStoragePlans').variables).toEqual({
    plans: [{ id: 'S20', gigabytes: 20, priceChf: 5 }, { id: 'S50', gigabytes: 50, priceChf: 12 }],
    onSale: true,
  });
});

test('admins see the disk, the space promised and record the off-site backup check', async ({ page, context }) => {
  await signInAs(context, { roles: ['ADMIN'] });
  const sent: any[] = [];
  const GB = 1e9;
  const capacity = (backup: any) => ({
    __typename: 'RecordingStorageCapacity',
    disk: { totalBytes: 421.6 * GB, freeBytes: 361.5 * GB, usedBytes: 60.1 * GB, usedRatio: 0.1426 },
    teachers: 12, freeBytesPerTeacher: 5 * GB, bonusBytes: 0, activePlans: 0, planBytes: 0, adminBytes: 2 * GB, promisedBytes: 62 * GB, promisedRatio: 0.147,
    recordingsBytes: 4 * GB, plansPaused: false, backupCurrent: Boolean(backup),
    warnings: backup ? [] : ['No off-site backup of private recordings has been verified.'],
    onSaleBlockers: backup ? [] : ['Record a verified off-site backup of private recordings (with a test restore) first - at most 35 days old.'],
    backup,
  });
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'RecordingStorageCapacity' ? { recordingStorageCapacity: capacity(null) }
        : op === 'RecordStorageBackupCheck' ? { recordStorageBackupCheck: capacity({ checkedAt: '2026-12-20T18:00:00.000Z', location: body.variables.location, restoredFile: body.variables.restoredFile, note: body.variables.note }) }
          : op === 'AdminStoragePlans' ? { adminStoragePlans: { onSale: false, plans: [] } }
            : op === 'AdminRecordingStorage' ? { adminRecordingStorage: [] }
              : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
  await page.goto('/admin?tab=library');
  const card = page.getByTestId('admin-storage-capacity');
  await expect(card.getByTestId('capacity-disk')).toContainText('60 GB of 422 GB used (14%), 362 GB free');
  await expect(card.getByTestId('capacity-promised')).toContainText('12 teachers × 5 GB free');
  await expect(card.getByTestId('capacity-warnings')).toContainText('No off-site backup');
  await expect(card.getByTestId('capacity-blockers')).toContainText('test restore');
  await card.getByRole('button', { name: 'I verified the backup today' }).click();
  await card.getByLabel('Backup location').fill('Storage Box (Falkenstein)');
  await card.getByLabel('Restored file').fill('3f2a….flac');
  await card.getByRole('button', { name: 'Record the check' }).click();
  await expect(card.getByRole('status')).toHaveText('Backup check recorded.');
  expect(sent.find((body) => body.operationName === 'RecordStorageBackupCheck').variables).toEqual({ location: 'Storage Box (Falkenstein)', restoredFile: '3f2a….flac', note: null });
  await expect(card.getByTestId('capacity-backup')).toContainText('Storage Box (Falkenstein)');
  await expect(card.getByTestId('capacity-blockers')).toHaveCount(0);
});
