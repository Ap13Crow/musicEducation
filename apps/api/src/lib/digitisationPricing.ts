// Digitisation service pricing (docs/plans/digitisation-service.md, slice 2).
// Pure and in integer cents, so a quote is exact and the same everywhere:
// the public configurator, checkout (which re-quotes on the server) and the
// admin "preview quote". Prices come from the newest
// DigitisationPriceVersion; the catalogue (what each SKU is) lives here.

export const DIGITISATION_COUNTRIES = [
  { code: 'US', name: 'United States', currency: 'USD' },
  { code: 'FR', name: 'France', currency: 'EUR' },
  { code: 'DE', name: 'Germany', currency: 'EUR' },
  { code: 'GB', name: 'United Kingdom', currency: 'GBP' },
  { code: 'CH', name: 'Switzerland', currency: 'CHF' },
] as const;

export const DIGITISATION_CURRENCIES = ['USD', 'EUR', 'GBP', 'CHF'] as const;
export type Currency = (typeof DIGITISATION_CURRENCIES)[number];

export type SkuKind = 'MEDIA' | 'MEDIA_OPTION' | 'ITEM_OPTION' | 'ORDER_OPTION' | 'FEE' | 'INFO';

// MEDIA: one physical item (both sides). MEDIA_OPTION: an extra on one kind
// of media only. ITEM_OPTION: an extra per item of any kind. ORDER_OPTION:
// once per order or per copy. FEE: added to every order. INFO: shown, never
// in a quote (custom work is quoted by hand).
export const DIGITISATION_SKUS = [
  { sku: 'CASSETTE', kind: 'MEDIA', label: 'Cassette', description: 'Both sides, up to 2 × 45 minutes.' },
  { sku: 'VINYL_LP', kind: 'MEDIA', label: 'Vinyl LP (12")', description: 'Both sides, wet-cleaned before transfer.' },
  { sku: 'VINYL_SINGLE', kind: 'MEDIA', label: 'Vinyl single / EP (7"–10")', description: 'Both sides, wet-cleaned before transfer.' },
  { sku: 'SHELLAC_78', kind: 'MEDIA', label: '78 rpm shellac record', description: 'Both sides, played with a matched stylus.' },
  { sku: 'AUDIO_CD', kind: 'MEDIA', label: 'Audio CD', description: 'Secure lossless rip with track names.' },
  { sku: 'CASSETTE_LONG', kind: 'MEDIA_OPTION', label: 'Long cassette (up to 2 × 60 minutes)', description: 'Surcharge per long tape.', appliesTo: 'CASSETTE' },
  { sku: 'RESTORATION', kind: 'ITEM_OPTION', label: 'Hand restoration', description: 'Clicks, hiss and crackle removed by an engineer.' },
  { sku: 'REMASTER', kind: 'ITEM_OPTION', label: 'Engineer remaster', description: 'Logic Pro mastering: tone, level, dynamics and album flow.' },
  { sku: 'USB_STICK', kind: 'ORDER_OPTION', label: 'USB stick (64 GB)', description: 'All your files, sent with your originals.' },
  { sku: 'CD_COPY', kind: 'ORDER_OPTION', label: 'Audio CD copy', description: 'Per disc, sent with your originals.' },
  { sku: 'HANDLING', kind: 'FEE', label: 'Care and handling', description: 'Packing check, condition report and safe storage.' },
  { sku: 'CUSTOM_HOUR', kind: 'INFO', label: 'Custom studio work', description: 'Per hour, quoted on request.' },
] as const;

export type Sku = (typeof DIGITISATION_SKUS)[number]['sku'];
export const MEDIA_SKUS = DIGITISATION_SKUS.filter((entry) => entry.kind === 'MEDIA').map((entry) => entry.sku) as Sku[];
const SKU_INFO = new Map<string, (typeof DIGITISATION_SKUS)[number]>(DIGITISATION_SKUS.map((entry) => [entry.sku, entry]));

export type DiscountTier = { minItems: number; percent: number };
export type PricingRules = {
  discountTiers: DiscountTier[];
  // Margin on live carrier rates for fuel surcharges and rate drift.
  shippingBufferPercent: number;
  // Of the declared value, for optional shipping insurance.
  insurancePercent: number;
};

export const DEFAULT_RULES: PricingRules = {
  discountTiers: [
    { minItems: 10, percent: 10 },
    { minItems: 25, percent: 15 },
    { minItems: 50, percent: 20 },
  ],
  shippingBufferPercent: 5,
  insurancePercent: 2,
};

export type PriceTable = Map<string, number>; // `${sku}:${currency}` -> cents (active prices only)

export type QuoteLineInput = {
  sku: string;
  quantity: number;
  // How many of these items get each option (clamped to quantity).
  restoration?: number;
  remaster?: number;
  long?: number; // cassettes only
};

export type QuoteInput = {
  country: string;
  lines: QuoteLineInput[];
  usbStick?: boolean;
  cdCopies?: number;
};

export type QuoteLine = {
  sku: string;
  label: string;
  quantity: number;
  unitCents: number;
  totalCents: number;
  discountable: boolean;
};

export type Quote = {
  country: string;
  currency: Currency;
  lines: QuoteLine[];
  itemCount: number;
  discountableCents: number;
  discountPercent: number;
  discountCents: number;
  totalCents: number;
  // Next volume step, to nudge "add 2 more for 10% off".
  nextTier: { minItems: number; percent: number; itemsToGo: number } | null;
  // Media types or options the current price list doesn't offer.
  unavailable: string[];
};

export class QuoteError extends Error {}

export const MAX_ITEMS_PER_LINE = 500;
// Copies of the digitised audio as CDs - a keepsake, not mass copying.
export const MAX_CD_COPIES = 10;

export function currencyForCountry(country: string): Currency {
  const entry = DIGITISATION_COUNTRIES.find((candidate) => candidate.code === country);
  if (!entry) throw new QuoteError('We collect from the United States, France, Germany, the United Kingdom and Switzerland.');
  return entry.currency;
}

export function priceTable(prices: { sku: string; currency: string; amountCents: number; active?: boolean | null }[]): PriceTable {
  const table: PriceTable = new Map();
  for (const price of prices) if (price.active !== false) table.set(`${price.sku}:${price.currency}`, price.amountCents);
  return table;
}

export function parseRules(value: unknown): PricingRules {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<PricingRules>;
  const tiers = Array.isArray(raw.discountTiers) ? raw.discountTiers : DEFAULT_RULES.discountTiers;
  const percent = (n: unknown, fallback: number) => (Number.isFinite(Number(n)) ? Math.min(Math.max(Number(n), 0), 100) : fallback);
  return {
    discountTiers: tiers
      .map((tier: any) => ({ minItems: Math.max(1, Math.trunc(Number(tier?.minItems) || 0)), percent: percent(tier?.percent, 0) }))
      .filter((tier) => tier.percent > 0)
      .sort((a, b) => a.minItems - b.minItems),
    shippingBufferPercent: percent(raw.shippingBufferPercent, DEFAULT_RULES.shippingBufferPercent),
    insurancePercent: percent(raw.insurancePercent, DEFAULT_RULES.insurancePercent),
  };
}

const count = (value: unknown, max: number) => Math.min(Math.max(Math.trunc(Number(value) || 0), 0), max);

export function discountFor(itemCount: number, rules: PricingRules): number {
  let percent = 0;
  for (const tier of rules.discountTiers) if (itemCount >= tier.minItems) percent = Math.max(percent, tier.percent);
  return percent;
}

export function computeQuote(input: QuoteInput, table: PriceTable, rules: PricingRules): Quote {
  const currency = currencyForCountry(input.country);
  const price = (sku: string) => table.get(`${sku}:${currency}`);
  const lines: QuoteLine[] = [];
  const unavailable: string[] = [];
  const add = (sku: string, quantity: number, discountable: boolean, label?: string) => {
    if (quantity <= 0) return;
    const unit = price(sku);
    if (unit === undefined) {
      unavailable.push(sku);
      return;
    }
    lines.push({ sku, label: label ?? SKU_INFO.get(sku)?.label ?? sku, quantity, unitCents: unit, totalCents: unit * quantity, discountable });
  };

  // One line per media type, however the client split them.
  const merged = new Map<string, { quantity: number; restoration: number; remaster: number; long: number }>();
  for (const line of input.lines ?? []) {
    const info = SKU_INFO.get(line.sku);
    if (!info || info.kind !== 'MEDIA') throw new QuoteError(`Unknown media type: ${line.sku}.`);
    const quantity = count(line.quantity, MAX_ITEMS_PER_LINE);
    const current = merged.get(line.sku) ?? { quantity: 0, restoration: 0, remaster: 0, long: 0 };
    current.quantity += quantity;
    current.restoration += Math.min(count(line.restoration, MAX_ITEMS_PER_LINE), quantity);
    current.remaster += Math.min(count(line.remaster, MAX_ITEMS_PER_LINE), quantity);
    current.long += line.sku === 'CASSETTE' ? Math.min(count(line.long, MAX_ITEMS_PER_LINE), quantity) : 0;
    merged.set(line.sku, current);
  }

  let itemCount = 0;
  let restoration = 0;
  let remaster = 0;
  for (const sku of MEDIA_SKUS) {
    const line = merged.get(sku);
    if (!line || line.quantity === 0) continue;
    itemCount += line.quantity;
    add(sku, line.quantity, true);
    add('CASSETTE_LONG', line.long, true);
    restoration += line.restoration;
    remaster += line.remaster;
  }
  if (itemCount === 0) throw new QuoteError('Add at least one cassette, record or CD.');
  add('RESTORATION', restoration, true);
  add('REMASTER', remaster, true);
  if (input.usbStick) add('USB_STICK', 1, false);
  add('CD_COPY', count(input.cdCopies, MAX_CD_COPIES), false);
  add('HANDLING', 1, false);

  const discountableCents = lines.filter((line) => line.discountable).reduce((sum, line) => sum + line.totalCents, 0);
  const discountPercent = discountFor(itemCount, rules);
  const discountCents = Math.round((discountableCents * discountPercent) / 100);
  const totalCents = lines.reduce((sum, line) => sum + line.totalCents, 0) - discountCents;
  const next = rules.discountTiers.find((tier) => tier.minItems > itemCount && tier.percent > discountPercent);

  return {
    country: input.country,
    currency,
    lines,
    itemCount,
    discountableCents,
    discountPercent,
    discountCents,
    totalCents,
    nextTier: next ? { ...next, itemsToGo: next.minItems - itemCount } : null,
    unavailable: [...new Set(unavailable)],
  };
}

// Validates an admin's new price list: every listed SKU/currency a whole,
// non-negative number of cents, nothing unknown.
export function validatePriceRows(rows: { sku: string; currency: string; amountCents: number; active?: boolean }[]) {
  const seen = new Set<string>();
  for (const row of rows) {
    if (!SKU_INFO.has(row.sku)) throw new QuoteError(`Unknown SKU: ${row.sku}.`);
    if (!(DIGITISATION_CURRENCIES as readonly string[]).includes(row.currency)) throw new QuoteError(`Unknown currency: ${row.currency}.`);
    if (!Number.isInteger(row.amountCents) || row.amountCents < 0 || row.amountCents > 10_000_00) {
      throw new QuoteError(`${row.sku} ${row.currency}: enter a price between 0 and 10,000.`);
    }
    const key = `${row.sku}:${row.currency}`;
    if (seen.has(key)) throw new QuoteError(`${row.sku} ${row.currency} is listed twice.`);
    seen.add(key);
  }
}
