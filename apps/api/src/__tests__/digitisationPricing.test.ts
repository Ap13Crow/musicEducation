import {
  DEFAULT_RULES,
  QuoteError,
  computeQuote,
  currencyForCountry,
  discountFor,
  parseRules,
  priceTable,
  validatePriceRows,
} from '../lib/digitisationPricing';

// The launch price list (migration 061), in cents.
const LAUNCH: Record<string, [number, number, number, number]> = {
  CASSETTE: [36, 34, 29, 34], CASSETTE_LONG: [10, 9, 8, 9], VINYL_LP: [36, 34, 29, 34], VINYL_SINGLE: [18, 17, 15, 17],
  SHELLAC_78: [30, 28, 24, 28], AUDIO_CD: [9, 9, 8, 9], RESTORATION: [14, 13, 11, 13], REMASTER: [49, 45, 39, 45],
  CUSTOM_HOUR: [95, 89, 79, 89], USB_STICK: [19, 18, 15, 18], CD_COPY: [9, 9, 8, 9], HANDLING: [15, 14, 12, 14],
};
const table = priceTable(
  Object.entries(LAUNCH).flatMap(([sku, values]) =>
    (['USD', 'EUR', 'GBP', 'CHF'] as const).map((currency, i) => ({ sku, currency, amountCents: values[i] * 100 })),
  ),
);

describe('digitisation pricing', () => {
  it('prices in the local currency of the pickup country', () => {
    expect(currencyForCountry('US')).toBe('USD');
    expect(currencyForCountry('FR')).toBe('EUR');
    expect(currencyForCountry('DE')).toBe('EUR');
    expect(currencyForCountry('GB')).toBe('GBP');
    expect(currencyForCountry('CH')).toBe('CHF');
    expect(() => currencyForCountry('IT')).toThrow(QuoteError);
  });

  it('quotes a small US order with options and the handling fee', () => {
    const quote = computeQuote(
      { country: 'US', lines: [{ sku: 'CASSETTE', quantity: 3, long: 1, restoration: 2 }, { sku: 'VINYL_LP', quantity: 2, remaster: 1 }], usbStick: true },
      table,
      DEFAULT_RULES,
    );
    // 3×36 + 1×10 + 2×36 + 2×14 + 1×49 = 267; + USB 19 + handling 15 = 301
    expect(quote.currency).toBe('USD');
    expect(quote.itemCount).toBe(5);
    expect(quote.discountPercent).toBe(0);
    expect(quote.totalCents).toBe(30100);
    expect(quote.lines.map((line) => line.sku)).toEqual(['CASSETTE', 'CASSETTE_LONG', 'VINYL_LP', 'RESTORATION', 'REMASTER', 'USB_STICK', 'HANDLING']);
    expect(quote.nextTier).toEqual({ minItems: 10, percent: 10, itemsToGo: 5 });
  });

  it('gives the volume discount on the service only, not on add-ons or handling', () => {
    const quote = computeQuote({ country: 'CH', lines: [{ sku: 'VINYL_LP', quantity: 25 }], cdCopies: 2 }, table, DEFAULT_RULES);
    // service 25×34 = 850, −15% = 127.50; + 2 CD copies 18 + handling 14
    expect(quote.discountPercent).toBe(15);
    expect(quote.discountCents).toBe(12750);
    expect(quote.totalCents).toBe(85000 - 12750 + 1800 + 1400);
    expect(quote.nextTier).toEqual({ minItems: 50, percent: 20, itemsToGo: 25 });
  });

  it('limits CD copies to 10 - a keepsake, not mass copying', () => {
    const quote = computeQuote({ country: 'CH', lines: [{ sku: 'VINYL_LP', quantity: 1 }], cdCopies: 50 }, table, DEFAULT_RULES);
    expect(quote.lines.find((line) => line.sku === 'CD_COPY')?.quantity).toBe(10);
  });

  it('merges split lines and clamps options to the number of items', () => {
    const quote = computeQuote(
      { country: 'GB', lines: [{ sku: 'AUDIO_CD', quantity: 2, restoration: 5 }, { sku: 'AUDIO_CD', quantity: 1 }, { sku: 'VINYL_LP', quantity: 1, long: 1 }] },
      table,
      DEFAULT_RULES,
    );
    expect(quote.lines.find((line) => line.sku === 'AUDIO_CD')?.quantity).toBe(3);
    expect(quote.lines.find((line) => line.sku === 'RESTORATION')?.quantity).toBe(2);
    // "long" only applies to cassettes
    expect(quote.lines.some((line) => line.sku === 'CASSETTE_LONG')).toBe(false);
  });

  it('refuses an empty basket, unknown media and negative counts', () => {
    expect(() => computeQuote({ country: 'US', lines: [] }, table, DEFAULT_RULES)).toThrow('Add at least one');
    expect(() => computeQuote({ country: 'US', lines: [{ sku: 'HANDLING', quantity: 1 }] }, table, DEFAULT_RULES)).toThrow('Unknown media');
    expect(() => computeQuote({ country: 'US', lines: [{ sku: 'CASSETTE', quantity: -4 }] }, table, DEFAULT_RULES)).toThrow('Add at least one');
  });

  it('reports media a price list does not offer instead of pricing it at zero', () => {
    const partial = priceTable([{ sku: 'CASSETTE', currency: 'USD', amountCents: 3600 }, { sku: 'SHELLAC_78', currency: 'USD', amountCents: 3000, active: false }]);
    const quote = computeQuote({ country: 'US', lines: [{ sku: 'CASSETTE', quantity: 1 }, { sku: 'SHELLAC_78', quantity: 1 }] }, partial, DEFAULT_RULES);
    expect(quote.unavailable).toEqual(expect.arrayContaining(['SHELLAC_78', 'HANDLING']));
    expect(quote.totalCents).toBe(3600);
  });

  it('rounds the discount to whole cents', () => {
    const odd = priceTable([{ sku: 'AUDIO_CD', currency: 'EUR', amountCents: 333 }, { sku: 'HANDLING', currency: 'EUR', amountCents: 0 }]);
    const quote = computeQuote({ country: 'DE', lines: [{ sku: 'AUDIO_CD', quantity: 11 }] }, odd, DEFAULT_RULES);
    expect(quote.discountCents).toBe(366); // 10% of 3663
    expect(Number.isInteger(quote.totalCents)).toBe(true);
  });

  it('reads rules defensively and picks the best tier reached', () => {
    const rules = parseRules({ discountTiers: [{ minItems: 25, percent: 15 }, { minItems: 10, percent: 10 }, { minItems: 5, percent: 0 }], shippingBufferPercent: 500 });
    expect(rules.discountTiers).toEqual([{ minItems: 10, percent: 10 }, { minItems: 25, percent: 15 }]);
    expect(rules.shippingBufferPercent).toBe(100);
    expect(discountFor(9, rules)).toBe(0);
    expect(discountFor(30, rules)).toBe(15);
    expect(parseRules(null)).toEqual(DEFAULT_RULES);
  });

  it('validates an admin price list', () => {
    expect(() => validatePriceRows([{ sku: 'CASSETTE', currency: 'USD', amountCents: 3600 }])).not.toThrow();
    expect(() => validatePriceRows([{ sku: 'NOPE', currency: 'USD', amountCents: 1 }])).toThrow('Unknown SKU');
    expect(() => validatePriceRows([{ sku: 'CASSETTE', currency: 'JPY', amountCents: 1 }])).toThrow('Unknown currency');
    expect(() => validatePriceRows([{ sku: 'CASSETTE', currency: 'USD', amountCents: 12.5 }])).toThrow('between 0');
    expect(() =>
      validatePriceRows([{ sku: 'CASSETTE', currency: 'USD', amountCents: 1 }, { sku: 'CASSETTE', currency: 'USD', amountCents: 2 }]),
    ).toThrow('twice');
  });
});
