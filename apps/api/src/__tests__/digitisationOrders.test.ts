import { DEFAULT_RULES, computeQuote, priceTable } from '../lib/digitisationPricing';
import { OrderInputError, checkoutTotals, customerCanCancel, formatOrderNumber, labAddressLines, orderSteps, parseShippingChoice, validateAddress } from '../lib/digitisationOrders';

import { digitisationOrderMail } from '../lib/digitisationMail';

const table = priceTable([
  { sku: 'VINYL_LP', currency: 'USD', amountCents: 3600 },
  { sku: 'HANDLING', currency: 'USD', amountCents: 1500 },
  { sku: 'VINYL_LP', currency: 'CHF', amountCents: 3400 },
  { sku: 'HANDLING', currency: 'CHF', amountCents: 1400 },
]);

const address = {
  name: 'Ada Lovelace', street1: '1 Main St', postalCode: '10001', city: 'New York', region: 'NY', country: 'us', phone: '+1 212 555 0100',
};

describe('digitisation orders', () => {
  it('numbers orders per year', () => {
    expect(formatOrderNumber(2027, 42)).toBe('MMC-D-2027-0042');
    expect(formatOrderNumber(2027, 12345)).toBe('MMC-D-2027-12345');
  });

  it('validates courier addresses per country', () => {
    expect(validateAddress(address, 'Pickup').country).toBe('US');
    expect(() => validateAddress({ ...address, region: '' }, 'Pickup')).toThrow('state');
    expect(() => validateAddress({ ...address, postalCode: '1234' }, 'Pickup')).toThrow('postal code');
    expect(() => validateAddress({ ...address, phone: 'none' }, 'Pickup')).toThrow('phone');
    expect(() => validateAddress({ ...address, country: 'IT' }, 'Pickup')).toThrow(OrderInputError);
    expect(validateAddress({ ...address, country: 'GB', postalCode: 'sw1a 1aa', region: null }, 'Pickup').postalCode).toBe('SW1A 1AA');
    expect(validateAddress({ ...address, country: 'CH', postalCode: '8001', region: null }, 'Pickup').region).toBeNull();
  });

  it('adds shipping legs and insurance to the service total', () => {
    const quote = computeQuote({ country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 10 }] }, table, DEFAULT_RULES);
    // service 360 - 10% = 324 + handling 15 = 339
    const both = checkoutTotals(quote, { labCountry: 'CH', originals: 'RETURN', declaredValueCents: 50000, insured: true, rules: DEFAULT_RULES });
    // international leg 69 * 1.05 = 72.45, twice; insurance 2% of 500 = 10, both ways = 20
    expect(both.extraLines.map((line) => [line.sku, line.totalCents])).toEqual([['SHIPPING_INBOUND', 7245], ['SHIPPING_RETURN', 7245], ['INSURANCE', 2000]]);
    expect(both.totalCents).toBe(33900 + 7245 * 2 + 2000);
    expect(both.lines.find((line) => line.sku === 'DISCOUNT')?.totalCents).toBe(-3600);

    const donated = checkoutTotals(quote, { labCountry: 'US', originals: 'DONATE', declaredValueCents: 0, insured: false, rules: DEFAULT_RULES });
    expect(donated.extraLines.map((line) => [line.sku, line.totalCents])).toEqual([['SHIPPING_INBOUND', 1995]]);
    expect(() => checkoutTotals(quote, { labCountry: 'CH', originals: 'RETURN', declaredValueCents: 0, insured: true, rules: DEFAULT_RULES })).toThrow('value to insure');
  });

  it('leaves out shipping and insurance for legs on the customer\'s own carrier', () => {
    const quote = computeQuote({ country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 10 }] }, table, DEFAULT_RULES);
    const base = { labCountry: 'CH', originals: 'RETURN' as const, declaredValueCents: 50000, rules: DEFAULT_RULES };
    const ownIn = checkoutTotals(quote, { ...base, insured: true, inboundShipping: 'OWN', returnShipping: 'LABEL' });
    // only the return leg on our label: 72.45 and insurance one way = 10
    expect(ownIn.extraLines.map((line) => [line.sku, line.totalCents])).toEqual([['SHIPPING_RETURN', 7245], ['INSURANCE', 1000]]);
    expect(ownIn.extraLines.find((line) => line.sku === 'INSURANCE')?.label).toContain('on the way back');
    const ownBoth = checkoutTotals(quote, { ...base, insured: false, inboundShipping: 'OWN', returnShipping: 'OWN' });
    expect(ownBoth.extraLines).toEqual([]);
    expect(ownBoth.totalCents).toBe(33900);
    expect(() => checkoutTotals(quote, { ...base, insured: true, inboundShipping: 'OWN', returnShipping: 'OWN' })).toThrow('insure the parcel with them');
    const ownBack = checkoutTotals(quote, { ...base, insured: true, inboundShipping: 'LABEL', returnShipping: 'OWN' });
    expect(ownBack.extraLines.map((line) => line.sku)).toEqual(['SHIPPING_INBOUND', 'INSURANCE']);
    expect(ownBack.extraLines.find((line) => line.sku === 'INSURANCE')?.label).toContain('to our studio');
  });

  it('reads the shipping choice and the steps of an own-carrier order', () => {
    expect(parseShippingChoice(undefined)).toBe('LABEL');
    expect(parseShippingChoice('own')).toBe('OWN');
    expect(() => parseShippingChoice('COURIER')).toThrow(OrderInputError);
    expect(orderSteps('OWN_CARRIER')).toContain('AWAITING_PARCEL');
    expect(orderSteps('DROP_OFF')).not.toContain('AWAITING_PARCEL');
    expect(customerCanCancel('AWAITING_PARCEL')).toBe(true);
    expect(customerCanCancel('IN_TRANSIT')).toBe(false);
    expect(labAddressLines({ name: 'MyMusic.Coach (CH)', street1: 'Loretostrasse 3', street2: null, postalCode: '6300', city: 'Zug', region: null, country: 'CH' }, 'MMC-D-2027-0001'))
      .toEqual(['MyMusic.Coach (CH)', 'Order MMC-D-2027-0001', 'Loretostrasse 3', '6300 Zug', 'Switzerland']);
  });

  it('lets customers cancel only until the label is issued', () => {
    expect(customerCanCancel('PENDING_PAYMENT')).toBe(true);
    expect(customerCanCancel('PAID')).toBe(true);
    expect(customerCanCancel('PICKUP_BOOKED')).toBe(false);
    expect(customerCanCancel('LABEL_READY')).toBe(false);
    expect(customerCanCancel('REFUNDED')).toBe(false);
  });

  it('builds the confirmation e-mail from the admin template, escaped', async () => {
    const prisma = { adminSetting: { findUnique: async () => ({ value: JSON.stringify({ subject: 'Thanks {{name}} - {{orderNumber}}', intro: 'Paid {{total}} <script>' }) }) } };
    const mail = await digitisationOrderMail(
      prisma,
      'ORDER_CONFIRMED',
      { number: 'MMC-D-2027-0001', status: 'PAID', currency: 'USD', totalCents: 48700, lines: [{ label: 'Vinyl LP (12")', quantity: 3, totalCents: 10800 }] },
      { name: 'Ada' },
      'https://mymusic.coach',
    );
    expect(mail.subject).toBe('Thanks Ada - MMC-D-2027-0001');
    expect(mail.html).toContain('Paid $487 &lt;script&gt;');
    expect(mail.html).toContain('3 × Vinyl LP (12&quot;)');
    expect(mail.html).toContain('https://mymusic.coach/library/digitise/orders/MMC-D-2027-0001');
  });
});
