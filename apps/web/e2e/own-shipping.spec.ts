import { expect, test, type Page } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// Own shipping (user decision 2026-12-20): at checkout the customer picks,
// per leg, our prepaid label or their own carrier / own prepaid return
// label. With their own carrier nothing is quoted, no shipping is charged
// and our insurance does not apply; after payment the order page shows the
// studio address, takes an optional carrier and tracking number, and the
// upload of the return label.

const NUMBER = 'MMC-D-2026-0077';
const DRAFT = { country: 'CH', media: { CASSETTE: { quantity: 2, restoration: 0, remaster: 0, long: 0 } }, usbStick: false, cdCopies: 0, originals: 'RETURN' };

let labelsOpen = true;
function checkoutAnswer(input: any) {
  const ownIn = input.inboundShipping === 'OWN';
  const ownBack = input.returnShipping === 'OWN';
  const extraLines = [
    ...(ownIn ? [] : [{ sku: 'SHIPPING_INBOUND', label: 'Prepaid label to our studio (UPS Standard)', quantity: 1, totalCents: 4995 }]),
    ...(ownBack ? [] : [{ sku: 'SHIPPING_RETURN', label: 'Return postage for your originals (UPS Standard)', quantity: 1, totalCents: 4995 }]),
  ];
  return {
    available: true, problems: [], currency: 'CHF', itemCount: 2, serviceCents: 8200, totalCents: 8200 + extraLines.reduce((sum, line) => sum + line.totalCents, 0),
    shippingEstimated: false, adminTrial: false, customsDeclaration: false,
    inboundShipping: input.inboundShipping ?? 'LABEL', returnShipping: input.returnShipping ?? 'LABEL', ownCrossBorder: false,
    labelInboundAvailable: labelsOpen, labelReturnAvailable: labelsOpen,
    ...(labelsOpen ? {} : {
      problems: [
        ...(input.inboundShipping === 'LABEL' ? ['Our prepaid label is not available in Germany yet.'] : []),
        ...(input.returnShipping === 'LABEL' ? ['Our prepaid return label is not available for Germany yet.'] : []),
      ],
    }),
    seller: { mode: 'LIVE' }, importCharges: [],
    lines: [{ sku: 'CASSETTE', label: 'Cassette', quantity: 2, totalCents: 8200 }], extraLines,
    lab: { code: 'CH', name: 'MyMusic.Coach (CH)', country: 'CH' },
    policies: [{ id: 'terms-9', kind: 'DIGITISATION_TERMS', version: 9, title: 'Digitisation terms', required: true }],
  };
}

async function mockCheckout(page: Page, sent: any[], saved: any = null) {
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'MyPostalAddress' ? { myPostalAddress: saved }
        : op === 'SaveMyPostalAddress' ? { saveMyPostalAddress: { __typename: 'PostalAddress', updatedAt: '2026-12-20T00:00:00Z', company: null, street2: null, region: null, phone: null, ...body.variables.input } }
        : op === 'DigitisationCheckout' ? { digitisationCheckout: checkoutAnswer(body.variables.input) }
        : op === 'DigitisationShippingOptions' ? {
          digitisationShippingOptions: {
            mode: 'LIVE', problems: [],
            inbound: body.variables.input.inboundShipping === 'OWN' ? [] : [{ id: 'rq_in', label: 'UPS Standard', deliveryDays: 2, amountCents: 4995, currency: 'CHF', dropOffCarrier: 'UPS', dropOffUrl: 'https://www.ups.com/dropoff/' }],
            returnOptions: body.variables.input.returnShipping === 'OWN' ? [] : [{ id: 'rq_ret', label: 'UPS Standard', deliveryDays: 2, amountCents: 4995, currency: 'CHF' }],
          },
        }
          : op === 'CreateDigitisationOrder' ? { createDigitisationOrder: { number: NUMBER, checkoutUrl: null } }
            : op === 'DigitisationOrder' ? { digitisationOrder: null }
              : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}

test('checkout with the customer\'s own carrier both ways: no quote, no shipping lines, no insurance', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  const sent: any[] = [];
  await mockCheckout(page, sent);
  await page.addInitScript((draft) => localStorage.setItem('mmc-digitise-draft', JSON.stringify(draft)), DRAFT);
  await page.goto('/library/digitise/checkout');

  await page.locator('#sender-firstName').fill('Heidi');
  await page.locator('#sender-lastName').fill('Muster');
  await page.locator('#sender-street1').fill('Bahnhofstrasse 1');
  await page.locator('#sender-postalCode').fill('8001');
  await page.locator('#sender-city').fill('Zürich');
  await page.locator('#sender-phone').fill('+41 44 123 45 67');

  // Our label by default: the carrier is asked for a price.
  await expect(page.getByTestId('inbound-way-label')).toBeChecked();
  await expect(page.getByText('Prepaid label to our studio').first()).toBeVisible();

  await page.getByTestId('inbound-way-own').check();
  await page.getByTestId('return-way-own').check();
  await expect(page.getByTestId('own-shipping-note')).toContainText('at your risk');
  await expect(page.getByTestId('own-shipping-note')).toContainText('return label arrives');
  await expect(page.getByText('Our insurance covers only parcels on our labels.')).toBeVisible();
  await expect(page.getByTestId('checkout-summary')).not.toContainText('Prepaid label');
  await expect(page.getByTestId('checkout-total')).toContainText('82');

  await page.getByRole('checkbox', { name: /Digitisation terms/ }).check();
  const quotesBefore = sent.filter((body) => body?.operationName === 'DigitisationShippingOptions' && body.variables.input.inboundShipping === 'OWN' && body.variables.input.returnShipping === 'OWN').length;
  expect(quotesBefore).toBe(0);
  await page.getByTestId('checkout-pay').click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'CreateDigitisationOrder')?.variables?.input).toMatchObject({
    inboundShipping: 'OWN', returnShipping: 'OWN', inboundRateId: null, returnRateId: null, insured: false,
  });
  // First and last name are asked separately and sent as one, in that order.
  expect(JSON.stringify(sent.find((body) => body?.operationName === 'CreateDigitisationOrder').variables.input)).toContain('"name":"Heidi Muster"');
});

test('mixed legs: own carrier to us, our return label back - only the return is quoted', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  const sent: any[] = [];
  await mockCheckout(page, sent);
  await page.addInitScript((draft) => localStorage.setItem('mmc-digitise-draft', JSON.stringify(draft)), DRAFT);
  await page.goto('/library/digitise/checkout');
  await page.locator('#sender-firstName').fill('Heidi');
  await page.locator('#sender-lastName').fill('Muster');
  await page.locator('#sender-street1').fill('Bahnhofstrasse 1');
  await page.locator('#sender-postalCode').fill('8001');
  await page.locator('#sender-city').fill('Zürich');
  await page.locator('#sender-phone').fill('+41 44 123 45 67');
  await page.getByTestId('inbound-way-own').check();
  await expect(page.getByText('Return postage for your originals').first()).toBeVisible();
  await expect(page.getByText(/Insure the parcel on the way back/)).toBeVisible();
  await page.getByRole('checkbox', { name: /Digitisation terms/ }).check();
  await page.getByTestId('checkout-pay').click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'CreateDigitisationOrder')?.variables?.input).toMatchObject({
    inboundShipping: 'OWN', returnShipping: 'LABEL', inboundRateId: null, returnRateId: 'rq_ret',
  });
});

const ORDER = {
  __typename: 'DigitisationOrder',
  id: 'order-77', number: NUMBER, status: 'AWAITING_PARCEL', statusLabel: 'Waiting for your parcel', country: 'CH', currency: 'CHF', totalCents: 8200, itemCount: 2,
  originalsChoice: 'RETURN', pickupAddress: { name: 'Heidi Muster', street1: 'Bahnhofstrasse 1', postalCode: '8001', city: 'Zürich', country: 'CH', phone: '+41 44 123 45 67' }, returnAddress: null,
  insured: false, declaredValueCents: 0, shippingEstimated: false, canCancel: true, canPay: false, createdAt: '2026-12-20T10:00:00.000Z', paidAt: '2026-12-20T10:05:00.000Z', customerNotes: null,
  deliveryMethod: 'OWN_CARRIER', returnMethod: 'OWN_LABEL',
  steps: ['PAID', 'AWAITING_PARCEL', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'FILES_READY', 'COMPLETED'],
  sendTo: ['MyMusic.Coach (CH)', `Order ${NUMBER}`, 'Loretostrasse 3', '6300 Zug', 'Switzerland'],
  canReportShipment: true, canUploadReturnLabel: true, ownShipment: null, returnLabel: null,
  lines: [{ sku: 'CASSETTE', label: 'Cassette', quantity: 2, totalCents: 8200 }],
  events: [{ id: 'e1', type: 'PAID', message: 'Payment received - thank you!', createdAt: '2026-12-20T10:05:00.000Z' }],
  shipments: [], shippingError: null, shippingAttempts: 0, recordings: [], zipUrl: null,
};

test('an own-carrier order shows where to send the parcel and takes the optional tracking number', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  const sent: any[] = [];
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'DigitisationOrder' ? { digitisationOrder: ORDER }
        : op === 'ReportDigitisationShipment' ? { reportDigitisationShipment: { ...ORDER, status: 'IN_TRANSIT', statusLabel: 'On the way', canCancel: false, ownShipment: { carrier: 'DPD', trackingNumber: '0123', shippedAt: '2026-12-21T09:00:00.000Z' } } }
          : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
  await page.goto(`/library/digitise/orders/${NUMBER}`);
  const card = page.getByTestId('order-send-to');
  await expect(card.getByTestId('order-send-to-address')).toContainText('Loretostrasse 3');
  await expect(card.getByTestId('order-send-to-address')).toContainText(`Order ${NUMBER}`);
  await expect(page.getByRole('list', { name: 'Progress' })).toContainText('Send your parcel');
  await expect(page.getByRole('list', { name: 'Progress' })).not.toContainText('Label ready');
  await expect(page.getByTestId('order-return-label')).toContainText('upload it here');
  await expect(page.getByText('Possible until you send your parcel.')).toBeVisible();

  await card.getByLabel('Carrier').fill('DPD');
  await card.getByLabel('Tracking number').fill('0123');
  await card.getByRole('button', { name: 'I have sent my parcel' }).click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'ReportDigitisationShipment')?.variables).toEqual({ number: NUMBER, carrier: 'DPD', trackingNumber: '0123' });
  await expect(page.getByTestId('order-status')).toHaveText('On the way');
});

// User decision 2026-12-20: the saved profile address fills in the order -
// confirmed as the shipping address, or another one is entered - and the
// order's country follows it.
const SAVED = { __typename: 'PostalAddress', firstName: 'Heidi', lastName: 'Muster', company: null, street1: 'Bahnhofstrasse 1', street2: null, postalCode: '8001', city: 'Zürich', region: null, country: 'CH', phone: '+41 44 123 45 67', updatedAt: '2026-12-20T00:00:00Z' };

test('checkout sends from the saved address after the customer confirms it', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  const sent: any[] = [];
  await mockCheckout(page, sent, SAVED);
  await page.addInitScript((draft) => localStorage.setItem('mmc-digitise-draft', JSON.stringify(draft)), DRAFT);
  await page.goto('/library/digitise/checkout');
  const choice = page.getByTestId('saved-address-choice');
  await expect(choice).toContainText('Heidi Muster, Bahnhofstrasse 1, 8001 Zürich, Switzerland');
  await expect(page.getByTestId('address-saved')).toBeChecked();
  await expect(page.locator('#sender-street1')).toHaveCount(0);
  await page.getByTestId('inbound-way-own').check();
  await page.getByTestId('return-way-own').check();
  await page.getByRole('checkbox', { name: /Digitisation terms/ }).check();
  await page.getByTestId('checkout-pay').click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'CreateDigitisationOrder')?.variables?.input?.pickupAddress).toMatchObject({ name: 'Heidi Muster', street1: 'Bahnhofstrasse 1', postalCode: '8001', city: 'Zürich', country: 'CH', phone: '+41 44 123 45 67' });
  expect(sent.some((body) => body?.operationName === 'SaveMyPostalAddress')).toBe(false);

  // A different address: an empty form, saved to the profile when asked.
  await page.goto('/library/digitise/checkout');
  await page.getByTestId('address-other').check();
  await expect(page.locator('#sender-street1')).toHaveValue('');
});

test('a saved address in another country offers to send from there', async ({ page, context }) => {
  await signInAs(context, { roles: ['STUDENT'] });
  const sent: any[] = [];
  await mockCheckout(page, sent, { ...SAVED, street1: 'Unter den Linden 1', postalCode: '10117', city: 'Berlin', country: 'DE' });
  await page.addInitScript((draft) => localStorage.setItem('mmc-digitise-draft', JSON.stringify(draft)), DRAFT);
  await page.goto('/library/digitise/checkout');
  const notice = page.getByTestId('saved-address-country');
  await expect(notice).toContainText('Your saved address is in Germany, but this order is for Switzerland.');
  await notice.getByRole('button', { name: 'Send from my address in Germany' }).click();
  await expect(page.getByTestId('saved-address-choice')).toContainText('Unter den Linden 1, 10117 Berlin, Germany');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('mmc-digitise-draft') ?? '{}').country)).toBe('DE');
  await expect.poll(() => sent.filter((body) => body?.operationName === 'DigitisationCheckout').at(-1)?.variables?.input?.country).toBe('DE');
});

// Where our prepaid label is not open yet (2026-12-20: every country
// showed two error messages), the checkout starts on the customer's own
// carrier and label and shows our label as not available - no error.
test('without our label the checkout starts on the own ways, without errors', async ({ page, context }) => {
  labelsOpen = false;
  try {
    await signInAs(context, { roles: ['STUDENT'] });
    const sent: any[] = [];
    await mockCheckout(page, sent);
    await page.addInitScript((draft) => localStorage.setItem('mmc-digitise-draft', JSON.stringify(draft)), DRAFT);
    await page.goto('/library/digitise/checkout');
    await expect(page.getByTestId('inbound-way-own')).toBeChecked();
    await expect(page.getByTestId('return-way-own')).toBeChecked();
    await expect(page.getByTestId('inbound-way-label')).toBeDisabled();
    await expect(page.getByTestId('return-way-label')).toBeDisabled();
    await expect(page.getByTestId('inbound-way-label-unavailable')).toHaveText('Not available in Switzerland yet.');
    await expect(page.getByTestId('return-way-label-unavailable')).toHaveText('Not available for Switzerland yet.');
    await expect(page.getByText(/is not available (in|for) Germany yet/)).toHaveCount(0);
    await expect.poll(() => sent.filter((body) => body?.operationName === 'DigitisationCheckout').at(-1)?.variables?.input).toMatchObject({ inboundShipping: 'OWN', returnShipping: 'OWN' });
  } finally {
    labelsOpen = true;
  }
});
