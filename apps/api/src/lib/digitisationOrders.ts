import { DIGITISATION_COUNTRIES, type PricingRules, type Quote } from './digitisationPricing.js';

// Digitisation orders (slice 3): addresses, pickup dates, the checkout total
// (service quote + shipping + insurance) and the order statuses. Pure and
// unit-tested; resolvers/digitisationOrders.ts does the database work.

export class OrderInputError extends Error {}

export const ORIGINALS_CHOICES = ['RETURN', 'DONATE', 'DISPOSE'] as const;
export type OriginalsChoice = (typeof ORIGINALS_CHOICES)[number];

export const ORDER_STATUSES = [
  'PENDING_PAYMENT', 'PAID', 'PICKUP_BOOKED', 'LABEL_READY', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'QUALITY_CHECK',
  'FILES_READY', 'RETURN_SHIPPED', 'COMPLETED', 'ON_HOLD', 'CANCELLED', 'REFUNDED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const STATUS_LABELS: Record<OrderStatus, string> = {
  PENDING_PAYMENT: 'Waiting for payment',
  PAID: 'Paid - booking the pickup',
  PICKUP_BOOKED: 'Pickup booked',
  LABEL_READY: 'Label ready - drop your parcel at a post office',
  IN_TRANSIT: 'On the way to our studio',
  RECEIVED: 'Arrived at our studio',
  IN_PROGRESS: 'Being digitised',
  QUALITY_CHECK: 'Quality check',
  FILES_READY: 'Recordings ready',
  RETURN_SHIPPED: 'Originals on their way back',
  COMPLETED: 'Completed',
  ON_HOLD: 'On hold - we will contact you',
  CANCELLED: 'Cancelled',
  REFUNDED: 'Cancelled and refunded',
};

// The main path, for the progress bar on the order page.
export const ORDER_STEPS: OrderStatus[] = ['PAID', 'PICKUP_BOOKED', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'FILES_READY', 'COMPLETED'];

// The customer may cancel until the courier is booked: unpaid orders are
// simply cancelled, paid ones fully refunded.
export function customerCanCancel(status: string): boolean {
  return status === 'PENDING_PAYMENT' || status === 'PAID';
}

export function formatOrderNumber(year: number, sequence: number): string {
  return `MMC-D-${year}-${String(sequence).padStart(4, '0')}`;
}

// ── Addresses ───────────────────────────────────────────────────────────────
export type PostalAddress = {
  name: string;
  company: string | null;
  street1: string;
  street2: string | null;
  postalCode: string;
  city: string;
  region: string | null;
  country: string;
  phone: string;
  email: string | null;
};

const SERVED = new Set<string>(DIGITISATION_COUNTRIES.map((country) => country.code));
const POSTAL_PATTERNS: Record<string, RegExp> = {
  US: /^\d{5}(-\d{4})?$/,
  FR: /^\d{5}$/,
  DE: /^\d{5}$/,
  CH: /^\d{4}$/,
  GB: /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/i,
};

function field(value: unknown, label: string, max: number, required: boolean): string | null {
  const cleaned = value == null ? '' : String(value).replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    if (required) throw new OrderInputError(`${label} is missing.`);
    return null;
  }
  if (cleaned.length > max) throw new OrderInputError(`${label} is too long (at most ${max} characters).`);
  return cleaned;
}

// Couriers need a full address and a phone number for the pickup.
export function validateAddress(input: any, label: string): PostalAddress {
  const country = String(input?.country ?? '').toUpperCase();
  if (!SERVED.has(country)) throw new OrderInputError(`${label}: we collect and deliver only in the US, France, Germany, the UK and Switzerland.`);
  const address: PostalAddress = {
    name: field(input?.name, `${label}: name`, 100, true)!,
    company: field(input?.company, `${label}: company`, 100, false),
    street1: field(input?.street1, `${label}: street`, 100, true)!,
    street2: field(input?.street2, `${label}: street line 2`, 100, false),
    postalCode: field(input?.postalCode, `${label}: postal code`, 12, true)!.toUpperCase(),
    city: field(input?.city, `${label}: city`, 80, true)!,
    region: field(input?.region, `${label}: state`, 60, country === 'US'),
    country,
    phone: field(input?.phone, `${label}: phone`, 30, true)!,
    email: field(input?.email, `${label}: e-mail`, 160, false),
  };
  if (!POSTAL_PATTERNS[country].test(address.postalCode)) throw new OrderInputError(`${label}: the postal code does not look right for ${country}.`);
  if (!/^\+?[0-9 ()./-]{6,}$/.test(address.phone) || address.phone.replace(/\D/g, '').length < 6) {
    throw new OrderInputError(`${label}: the phone number is not valid - the courier may need to call.`);
  }
  if (address.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address.email)) throw new OrderInputError(`${label}: the e-mail address is not valid.`);
  return address;
}

// ── Pickup dates ────────────────────────────────────────────────────────────
const isoWeekday = (date: Date) => ((date.getUTCDay() + 6) % 7) + 1; // 1 = Monday
const ymd = (date: Date) => date.toISOString().slice(0, 10);

// The next `count` days a courier can come: on the lab's pickup days, at
// least `leadDays` working days (Mon-Fri) after today.
export function pickupDates(lab: { pickupDays: number[]; pickupLeadDays: number }, now = new Date(), count = 10): string[] {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  let lead = Math.max(0, lab.pickupLeadDays);
  while (lead > 0) {
    day.setUTCDate(day.getUTCDate() + 1);
    if (isoWeekday(day) <= 5) lead--;
  }
  // Never today: the courier needs the label first.
  if (lab.pickupLeadDays === 0) day.setUTCDate(day.getUTCDate() + 1);
  const result: string[] = [];
  for (let guard = 0; result.length < count && guard < 60; guard++) {
    if (lab.pickupDays.includes(isoWeekday(day))) result.push(ymd(day));
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return result;
}

// ── Checkout total ──────────────────────────────────────────────────────────
// Shipping is the courier rate the customer chose (live EasyPost rates,
// slice 4, already converted and buffered). Until they have entered an
// address, the summary shows a flat estimate per leg instead: domestic
// when the customer and the lab are in the same country, otherwise
// international express. An order needs the live rates.
export const SHIPPING_ESTIMATE_CENTS: Record<string, { domestic: number; international: number }> = {
  USD: { domestic: 1900, international: 6900 },
  EUR: { domestic: 1500, international: 5900 },
  GBP: { domestic: 1200, international: 5500 },
  CHF: { domestic: 1400, international: 5900 },
};
export const MAX_DECLARED_VALUE_CENTS = 5_000_000;

export type CheckoutLine = { sku: string; label: string; quantity: number; unitCents: number; totalCents: number };
export type CheckoutTotals = {
  currency: string;
  serviceCents: number;
  lines: CheckoutLine[];
  extraLines: CheckoutLine[];
  totalCents: number;
  shippingEstimated: boolean;
};

const withBuffer = (cents: number, percent: number) => Math.round((cents * (100 + percent)) / 100);

export function checkoutTotals(
  quote: Quote,
  options: {
    labCountry: string;
    originals: OriginalsChoice;
    declaredValueCents: number;
    insured: boolean;
    rules: PricingRules;
    // Chosen live rates, in the order currency (buffer included).
    // dropOff: the customer drops the parcel at a post office with a
    // prepaid label (Swiss pilot) instead of a courier pickup.
    shipping?: { inbound: { amountCents: number; label: string } | null; ret: { amountCents: number; label: string } | null; dropOff?: boolean };
  },
): CheckoutTotals {
  const rates = SHIPPING_ESTIMATE_CENTS[quote.currency];
  if (!rates) throw new OrderInputError(`No shipping rates for ${quote.currency}.`);
  if (!Number.isInteger(options.declaredValueCents) || options.declaredValueCents < 0 || options.declaredValueCents > MAX_DECLARED_VALUE_CENTS) {
    throw new OrderInputError('The declared value must be between 0 and 50,000.');
  }
  if (options.insured && options.declaredValueCents === 0) throw new OrderInputError('Enter the value to insure.');
  const leg = withBuffer(quote.country === options.labCountry ? rates.domestic : rates.international, options.rules.shippingBufferPercent);
  const live = options.shipping;
  const wantReturn = options.originals === 'RETURN';
  const inbound = live?.inbound?.amountCents ?? leg;
  const back = live?.ret?.amountCents ?? leg;
  const shippingEstimated = !live?.inbound || (wantReturn && !live?.ret);
  const extraLines: CheckoutLine[] = [
    {
      sku: 'SHIPPING_PICKUP',
      label: live?.dropOff && live.inbound ? `Shipping to our studio (${live.inbound.label})` : live?.inbound ? `Courier pickup to our studio (${live.inbound.label})` : 'Courier pickup to our studio',
      quantity: 1,
      unitCents: inbound,
      totalCents: inbound,
    },
  ];
  if (wantReturn) {
    extraLines.push({ sku: 'SHIPPING_RETURN', label: live?.ret ? `Return of your originals (${live.ret.label})` : 'Return of your originals', quantity: 1, unitCents: back, totalCents: back });
  }
  if (options.insured) {
    const legs = options.originals === 'RETURN' ? 2 : 1;
    const premium = Math.max(100, Math.round((options.declaredValueCents * options.rules.insurancePercent) / 100)) * legs;
    extraLines.push({ sku: 'INSURANCE', label: `Shipping insurance (${legs === 2 ? 'both ways' : 'to our studio'})`, quantity: 1, unitCents: premium, totalCents: premium });
  }
  const lines: CheckoutLine[] = quote.lines.map(({ sku, label, quantity, unitCents, totalCents }) => ({ sku, label, quantity, unitCents, totalCents }));
  if (quote.discountCents > 0) {
    lines.push({ sku: 'DISCOUNT', label: `Volume discount (${quote.discountPercent}%)`, quantity: 1, unitCents: -quote.discountCents, totalCents: -quote.discountCents });
  }
  const extras = extraLines.reduce((sum, line) => sum + line.totalCents, 0);
  return { currency: quote.currency, serviceCents: quote.totalCents, lines, extraLines, totalCents: quote.totalCents + extras, shippingEstimated };
}
