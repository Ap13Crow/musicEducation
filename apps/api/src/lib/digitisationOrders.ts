import { DIGITISATION_COUNTRIES, type PricingRules, type Quote } from './digitisationPricing.js';

// Digitisation orders (slice 3): addresses, the checkout total (service
// quote + shipping + import charges + insurance) and the order statuses. Pure and
// unit-tested; resolvers/digitisationOrders.ts does the database work.

export class OrderInputError extends Error {}

export const ORIGINALS_CHOICES = ['RETURN', 'DONATE', 'DISPOSE'] as const;
export type OriginalsChoice = (typeof ORIGINALS_CHOICES)[number];

// How each leg travels (user decision 2026-12-20): on our prepaid label, or
// with a carrier the customer chooses and pays themselves. Chosen separately
// for the way in and, when the originals come back, the way back.
//   inbound  LABEL - our prepaid drop-off label (deliveryMethod DROP_OFF)
//            OWN   - the customer sends the parcel (deliveryMethod OWN_CARRIER)
//   return   LABEL - our prepaid return label (returnMethod LABEL)
//            OWN   - the customer sends us a prepaid label of their carrier
//                    and we hand the parcel over (returnMethod OWN_LABEL)
export const SHIPPING_CHOICES = ['LABEL', 'OWN'] as const;
export type ShippingChoice = (typeof SHIPPING_CHOICES)[number];
export const DELIVERY_METHOD_FOR: Record<ShippingChoice, string> = { LABEL: 'DROP_OFF', OWN: 'OWN_CARRIER' };
export const RETURN_METHOD_FOR: Record<ShippingChoice, string> = { LABEL: 'LABEL', OWN: 'OWN_LABEL' };

export function parseShippingChoice(value: unknown, fallback: ShippingChoice = 'LABEL'): ShippingChoice {
  if (value == null || value === '') return fallback;
  value = String(value).toUpperCase();
  if (!SHIPPING_CHOICES.includes(value as ShippingChoice)) throw new OrderInputError('Choose how your parcel travels: our prepaid label or your own carrier.');
  return value as ShippingChoice;
}

export const ORDER_STATUSES = [
  'PENDING_PAYMENT', 'PAID', 'PICKUP_BOOKED', 'LABEL_READY', 'AWAITING_PARCEL', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'QUALITY_CHECK',
  'FILES_READY', 'RETURN_SHIPPED', 'COMPLETED', 'ON_HOLD', 'CANCELLED', 'REFUNDED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const STATUS_LABELS: Record<OrderStatus, string> = {
  PENDING_PAYMENT: 'Waiting for payment',
  PAID: 'Paid - preparing your shipping label',
  PICKUP_BOOKED: 'Pickup booked',
  LABEL_READY: 'Label ready - drop your parcel off',
  AWAITING_PARCEL: 'Waiting for your parcel',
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
export const ORDER_STEPS: OrderStatus[] = ['PAID', 'LABEL_READY', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'FILES_READY', 'COMPLETED'];
// Orders the customer ships with their own carrier: no label to wait for.
export const OWN_CARRIER_STEPS: OrderStatus[] = ['PAID', 'AWAITING_PARCEL', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'FILES_READY', 'COMPLETED'];
export function orderSteps(deliveryMethod: string | null | undefined): OrderStatus[] {
  return deliveryMethod === 'OWN_CARRIER' ? OWN_CARRIER_STEPS : ORDER_STEPS;
}

// The customer may cancel until the shipping label is issued - or, with
// their own carrier, until they tell us the parcel is on its way: unpaid
// orders are simply cancelled, paid ones fully refunded.
export function customerCanCancel(status: string): boolean {
  return status === 'PENDING_PAYMENT' || status === 'PAID' || status === 'AWAITING_PARCEL';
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

// Carriers need a full address and a phone number on the label.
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
    throw new OrderInputError(`${label}: the phone number is not valid - the carrier may need to call.`);
  }
  if (address.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address.email)) throw new OrderInputError(`${label}: the e-mail address is not valid.`);
  return address;
}

// ── Checkout total ──────────────────────────────────────────────────────────
// Shipping is the quoted transport of each leg on its route (lib/
// digitisationDropOff.ts, already converted and buffered): the prepaid
// label to the lab and, when the originals come back, the return. Until
// the customer has entered an address, the summary shows a flat estimate
// per leg instead. Estimated import charges (duties, taxes, brokerage) of
// cross-border legs are separate lines, never part of the transport price.
// An order needs the quotes.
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

type QuotedLeg = { amountCents: number; label: string; rawCents?: number; rawCurrency?: string };
// "UPS Standard, carrier price CHF 12.40" - with the original amount when
// it was converted to the order currency.
function legLabel(leg: QuotedLeg, currency: string): string {
  if (!leg.rawCurrency || leg.rawCents == null) return leg.label;
  const price = `${leg.rawCurrency} ${(leg.rawCents / 100).toFixed(2)}`;
  return leg.rawCurrency === currency ? `${leg.label}, carrier price ${price}` : `${leg.label}, carrier price ${price} converted at the ECB rate`;
}

export function checkoutTotals(
  quote: Quote,
  options: {
    labCountry: string;
    originals: OriginalsChoice;
    declaredValueCents: number;
    insured: boolean;
    rules: PricingRules;
    // Quoted transport in the order currency: the carrier's price as quoted
    // (rawCents/rawCurrency), converted only when the currencies differ -
    // no buffer. Return postage and import charges are lines of their own.
    shipping?: { inbound: QuotedLeg | null; ret: QuotedLeg | null };
    // OWN: the customer pays their own carrier for that leg - no line here.
    inboundShipping?: ShippingChoice;
    returnShipping?: ShippingChoice;
    // Estimated import charges collected at checkout, in the order currency:
    // duty and tax on one line, brokerage (customs clearance) on another.
    importCharges?: Array<{ leg: 'INBOUND' | 'RETURN'; dutyCents: number; taxCents: number; brokerageCents: number }>;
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
  const ownInbound = options.inboundShipping === 'OWN';
  const ownReturn = wantReturn && options.returnShipping === 'OWN';
  const inbound = live?.inbound?.amountCents ?? leg;
  const back = live?.ret?.amountCents ?? leg;
  const shippingEstimated = (!ownInbound && !live?.inbound) || (wantReturn && !ownReturn && !live?.ret);
  const extraLines: CheckoutLine[] = [];
  if (!ownInbound) {
    extraLines.push({
      sku: 'SHIPPING_INBOUND',
      label: live?.inbound ? `Prepaid label to our studio (${legLabel(live.inbound, quote.currency)}), you drop the parcel off` : 'Prepaid label to our studio (estimate)',
      quantity: 1,
      unitCents: inbound,
      totalCents: inbound,
    });
  }
  if (wantReturn && !ownReturn) {
    extraLines.push({ sku: 'SHIPPING_RETURN', label: live?.ret ? `Return postage for your originals (${legLabel(live.ret, quote.currency)})` : 'Return postage for your originals (estimate)', quantity: 1, unitCents: back, totalCents: back });
  }
  for (const charge of options.importCharges ?? []) {
    if (charge.leg === 'RETURN' && (!wantReturn || ownReturn)) continue;
    if (charge.leg === 'INBOUND' && ownInbound) continue;
    const where = charge.leg === 'INBOUND' ? 'at our studio' : 'on the return';
    const suffix = charge.leg === 'INBOUND' ? '' : '_RETURN';
    const dutyTax = charge.dutyCents + charge.taxCents;
    if (dutyTax > 0) extraLines.push({ sku: `IMPORT_CHARGES${suffix}`, label: `Estimated import charges ${where} (duty and import tax)`, quantity: 1, unitCents: dutyTax, totalCents: dutyTax });
    if (charge.brokerageCents > 0) extraLines.push({ sku: `IMPORT_BROKERAGE${suffix}`, label: `Estimated customs clearance ${where} (brokerage)`, quantity: 1, unitCents: charge.brokerageCents, totalCents: charge.brokerageCents });
  }
  if (options.insured) {
    // Only the legs that travel on our labels can be insured with us.
    const ourInbound = !ownInbound;
    const ourReturn = wantReturn && !ownReturn;
    const legs = (ourInbound ? 1 : 0) + (ourReturn ? 1 : 0);
    if (legs === 0) throw new OrderInputError('Insurance covers only parcels on our labels - with your own carrier, insure the parcel with them.');
    const premium = Math.max(100, Math.round((options.declaredValueCents * options.rules.insurancePercent) / 100)) * legs;
    const which = legs === 2 ? 'both ways' : ourInbound ? 'to our studio' : 'on the way back';
    extraLines.push({ sku: 'INSURANCE', label: `Shipping insurance (${which})`, quantity: 1, unitCents: premium, totalCents: premium });
  }
  const lines: CheckoutLine[] = quote.lines.map(({ sku, label, quantity, unitCents, totalCents }) => ({ sku, label, quantity, unitCents, totalCents }));
  if (quote.discountCents > 0) {
    lines.push({ sku: 'DISCOUNT', label: `Volume discount (${quote.discountPercent}%)`, quantity: 1, unitCents: -quote.discountCents, totalCents: -quote.discountCents });
  }
  const extras = extraLines.reduce((sum, line) => sum + line.totalCents, 0);
  return { currency: quote.currency, serviceCents: quote.totalCents, lines, extraLines, totalCents: quote.totalCents + extras, shippingEstimated };
}

// Where a customer sends their own parcel: the lab's receiving address, with
// the order number so the studio can match the box (packing slip too).
export function labAddressLines(lab: any, orderNumber: string): string[] {
  if (!lab) return [];
  return [
    lab.name,
    `Order ${orderNumber}`,
    lab.street1,
    lab.street2,
    [lab.postalCode, lab.city].filter(Boolean).join(' '),
    lab.region,
    DIGITISATION_COUNTRIES.find((entry) => entry.code === lab.country)?.name ?? lab.country,
  ].filter((line): line is string => Boolean(line && String(line).trim()));
}
