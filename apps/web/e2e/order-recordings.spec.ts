import { expect, test, type Page } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// A finished digitisation order leads straight to its recordings (Listen
// now -> Library > My recordings for that order), and a quality request
// points at the recordings themselves - not just photos.

const NUMBER = 'MMC-D-2026-0042';
const RECORDINGS = [
  { id: 'rec-1', title: 'Tape 1 - Side A' },
  { id: 'rec-2', title: 'Tape 1 - Side B' },
];
const ORDER = {
  id: 'order-1', number: NUMBER, status: 'FILES_READY', statusLabel: 'Ready to listen', currency: 'CHF', totalCents: 8200, itemCount: 2,
  originalsChoice: 'RETURN', pickupAddress: {}, returnAddress: {}, insured: false, declaredValueCents: 0, shippingEstimated: false,
  canCancel: false, canPay: false, createdAt: '2026-12-01T10:00:00.000Z', paidAt: '2026-12-01T10:05:00.000Z', customerNotes: null,
  lines: [{ sku: 'CASSETTE', label: 'Cassette', quantity: 2, totalCents: 6800 }],
  events: [{ id: 'e1', type: 'FILES_READY', message: 'Your recordings are ready.', createdAt: '2026-12-10T10:00:00.000Z' }],
  shipments: [], shippingError: null, shippingAttempts: 0,
  recordings: RECORDINGS, zipUrl: `/api/digitisation/orders/${NUMBER}/recordings.zip?t=x`,
};

async function mockApi(page: Page, sent: any[] = []) {
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'DigitisationOrder' ? { digitisationOrder: ORDER }
        : op === 'SupportOrderRecordings' ? { digitisationOrder: { number: NUMBER, recordings: RECORDINGS } }
          : op === 'SupportNewContext' ? {
            supportTicketTypes: [{ type: 'DELIVERY', label: 'Delivery' }, { type: 'QUALITY', label: 'Quality of a recording' }, { type: 'OTHER', label: 'Something else' }],
            myDigitisationOrders: [{ number: NUMBER, statusLabel: 'Ready to listen', createdAt: ORDER.createdAt }],
          }
            : op === 'CreateSupportTicket' ? { createSupportTicket: { number: 'MMC-S-2026-0001', key: null } }
              : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}

test('a ready order offers Listen now, the ZIP and a problem report per recording', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  await mockApi(page);
  await page.goto(`/library/digitise/orders/${NUMBER}`);
  const card = page.getByTestId('order-recordings');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('order-listen')).toHaveAttribute('href', `/library?view=mine&order=${NUMBER}`);
  await expect(card.getByRole('link', { name: /Download all/ })).toBeVisible();
  await expect(card.getByRole('link', { name: 'Tape 1 - Side A' })).toHaveAttribute('href', '/library/rec-1');
  await expect(card.getByRole('link', { name: /Report a problem/ }).first()).toHaveAttribute('href', `/support/new?order=${NUMBER}&type=QUALITY&item=rec-1`);
});

test('a quality request sends the chosen recordings and where the problem is', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  const sent: any[] = [];
  await mockApi(page, sent);
  await page.goto(`/support/new?order=${NUMBER}&type=QUALITY&item=rec-1`);
  const picker = page.getByTestId('recording-picker');
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('checkbox', { name: 'Tape 1 - Side A' })).toBeChecked();
  await picker.getByLabel('Where in Tape 1 - Side A').fill('1:23');
  await picker.getByLabel('What you hear in Tape 1 - Side A').fill('a loud click');
  await picker.getByRole('checkbox', { name: 'Tape 1 - Side B' }).check();
  await page.getByLabel('Subject').fill('Clicks on tape 1');
  await page.getByLabel('Message').fill('Two places with clicks.');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'CreateSupportTicket')?.variables?.input?.recordings).toEqual([
    { itemId: 'rec-1', at: '1:23', note: 'a loud click' },
    { itemId: 'rec-2', at: null, note: null },
  ]);
});
