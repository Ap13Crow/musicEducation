import { DEFAULT_RULES, computeQuote, priceTable } from '../lib/digitisationPricing';
import { OrderInputError, checkoutTotals, customerCanCancel, formatOrderNumber, pickupDates, validateAddress } from '../lib/digitisationOrders';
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

  it('offers pickup days after the lead time, on the lab pickup days', () => {
    const friday = new Date('2027-01-08T15:00:00Z');
    // 2 working days after Friday = Tuesday; Mon-Fri only.
    expect(pickupDates({ pickupDays: [1, 2, 3, 4, 5], pickupLeadDays: 2 }, friday, 4)).toEqual(['2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15']);
    expect(pickupDates({ pickupDays: [2, 4], pickupLeadDays: 0 }, friday, 3)).toEqual(['2027-01-12', '2027-01-14', '2027-01-19']);
  });

  it('adds shipping legs and insurance to the service total', () => {
    const quote = computeQuote({ country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 10 }] }, table, DEFAULT_RULES);
    // service 360 - 10% = 324 + handling 15 = 339
    const both = checkoutTotals(quote, { labCountry: 'CH', originals: 'RETURN', declaredValueCents: 50000, insured: true, rules: DEFAULT_RULES });
    // international leg 69 * 1.05 = 72.45, twice; insurance 2% of 500 = 10, both ways = 20
    expect(both.extraLines.map((line) => [line.sku, line.totalCents])).toEqual([['SHIPPING_PICKUP', 7245], ['SHIPPING_RETURN', 7245], ['INSURANCE', 2000]]);
    expect(both.totalCents).toBe(33900 + 7245 * 2 + 2000);
    expect(both.lines.find((line) => line.sku === 'DISCOUNT')?.totalCents).toBe(-3600);

    const donated = checkoutTotals(quote, { labCountry: 'US', originals: 'DONATE', declaredValueCents: 0, insured: false, rules: DEFAULT_RULES });
    expect(donated.extraLines.map((line) => [line.sku, line.totalCents])).toEqual([['SHIPPING_PICKUP', 1995]]);
    expect(() => checkoutTotals(quote, { labCountry: 'CH', originals: 'RETURN', declaredValueCents: 0, insured: true, rules: DEFAULT_RULES })).toThrow('value to insure');
  });

  it('lets customers cancel only until the pickup is booked', () => {
    expect(customerCanCancel('PENDING_PAYMENT')).toBe(true);
    expect(customerCanCancel('PAID')).toBe(true);
    expect(customerCanCancel('PICKUP_BOOKED')).toBe(false);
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
