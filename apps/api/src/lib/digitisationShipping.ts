import { createHash } from 'node:crypto';
import type { ParcelPreset } from './digitisationLabs.js';
import type { PostalAddress } from './digitisationOrders.js';
import type { EpAddress, EpCustomsInfo, EpParcel, EpRate } from './shipping/easypost.js';

// Courier shipping of the digitisation service (slice 4), the pure part:
// parcel size, customs papers, which EasyPost rates to offer, labels for
// carriers and services, tracker states and the retry plan of the
// booking job. Unit-tested; lib/digitisationShippingService.ts does the
// EasyPost and database work.

export type Leg = 'INBOUND' | 'RETURN';
export const RATE_QUOTE_MINUTES = 120; // a rate offered at checkout stays valid this long
export const MAX_OPTIONS_PER_LEG = 4;
export const MAX_SHIPPING_ATTEMPTS = 6;
const BACKOFF_MINUTES = [5, 15, 60, 180, 360];

export class ShippingInputError extends Error {}

// Used when a lab has no presets yet (only possible while it is closed).
export const DEFAULT_PARCEL_PRESETS: ParcelPreset[] = [
  { name: 'Small box', maxItems: 10, lengthCm: 35, widthCm: 35, heightCm: 15, weightKg: 3 },
  { name: 'Medium box', maxItems: 30, lengthCm: 40, widthCm: 40, heightCm: 30, weightKg: 9 },
  { name: 'Large box', maxItems: 60, lengthCm: 50, widthCm: 40, heightCm: 40, weightKg: 18 },
];

const CM_PER_INCH = 2.54;
const OZ_PER_KG = 35.274;
const round1 = (value: number) => Math.round(value * 10) / 10;

// The smallest preset that holds the items; null if none is big enough.
export function parcelFor(presets: ParcelPreset[], itemCount: number): { preset: ParcelPreset; parcel: EpParcel } | null {
  const list = (presets.length ? presets : DEFAULT_PARCEL_PRESETS).slice().sort((a, b) => a.maxItems - b.maxItems);
  const preset = list.find((entry) => entry.maxItems >= itemCount);
  if (!preset) return null;
  return {
    preset,
    parcel: {
      length: round1(preset.lengthCm / CM_PER_INCH),
      width: round1(preset.widthCm / CM_PER_INCH),
      height: round1(preset.heightCm / CM_PER_INCH),
      weight: round1(preset.weightKg * OZ_PER_KG),
    },
  };
}

export function maxItemsPerParcel(presets: ParcelPreset[]): number {
  return Math.max(...(presets.length ? presets : DEFAULT_PARCEL_PRESETS).map((preset) => preset.maxItems));
}

// Couriers want plain digits: US numbers as 10 digits (USPS pickups refuse
// "+1 ..."), others as +<country code><number>.
export function courierPhone(phone: string, country: string): string {
  const digits = phone.replace(/\D/g, '');
  if (country === 'US') {
    if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
    return digits;
  }
  if (phone.trim().startsWith('+')) return `+${digits}`;
  if (digits.startsWith('00')) return `+${digits.slice(2)}`;
  return digits;
}

export function toEpAddress(address: PostalAddress): EpAddress {
  return {
    name: address.name,
    company: address.company,
    street1: address.street1,
    street2: address.street2,
    city: address.city,
    state: address.region,
    zip: address.postalCode,
    country: address.country,
    phone: courierPhone(address.phone, address.country),
    email: address.email,
  };
}

type LabAddress = {
  name: string;
  legalName?: string | null;
  street1?: string | null;
  street2?: string | null;
  postalCode?: string | null;
  city?: string | null;
  region?: string | null;
  country: string;
  phone?: string | null;
  email?: string | null;
};

export function labEpAddress(lab: LabAddress): EpAddress {
  if (!lab.street1 || !lab.postalCode || !lab.city || !lab.phone) {
    throw new ShippingInputError(`The lab ${lab.name} has no complete address yet (Admin > Digitisation > Labs).`);
  }
  return {
    name: 'mymusic.coach Digitisation',
    company: lab.legalName || lab.name,
    street1: lab.street1,
    street2: lab.street2,
    city: lab.city,
    state: lab.region,
    zip: lab.postalCode,
    country: lab.country,
    phone: courierPhone(lab.phone, lab.country),
    email: lab.email,
  };
}

// ── Customs ────────────────────────────────────────────────────────────────
// Only between countries. The customer's own recordings travel to us and
// back: "other" contents, returned if undeliverable. Value per item: the
// declared value spread over the items, at least 1 USD each.
const MEDIA_CUSTOMS: Record<string, { description: string; hs: string; gramsEach: number }> = {
  CASSETTE: { description: 'Audio cassettes (recorded)', hs: '852329', gramsEach: 70 },
  VINYL_LP: { description: 'Vinyl records (recorded)', hs: '852380', gramsEach: 230 },
  VINYL_SINGLE: { description: 'Vinyl singles (recorded)', hs: '852380', gramsEach: 60 },
  SHELLAC_78: { description: 'Shellac 78 rpm records (recorded)', hs: '852380', gramsEach: 250 },
  AUDIO_CD: { description: 'Audio CDs (recorded)', hs: '852349', gramsEach: 110 },
};

export function customsFor(input: {
  fromCountry: string;
  toCountry: string;
  leg: Leg;
  media: Array<{ sku: string; quantity: number }>;
  declaredValueUsdCents: number;
  signer: string;
  // Drop-off routes: whether the originals come back, and the procedure
  // confirmed for that case (named on the declaration).
  customsCase?: 'RETURN' | 'NO_RETURN';
  procedure?: string | null;
}): EpCustomsInfo | null {
  if (input.fromCountry === input.toCountry) return null;
  const media = input.media.filter((line) => line.quantity > 0 && MEDIA_CUSTOMS[line.sku]);
  const total = media.reduce((sum, line) => sum + line.quantity, 0);
  if (total === 0) throw new ShippingInputError('No recordings to declare.');
  const perItemUsd = Math.max(1, input.declaredValueUsdCents / 100 / total);
  const explanation =
    input.leg === 'RETURN'
      ? 'Customer-owned sound recordings returned after digitisation'
      : input.customsCase === 'NO_RETURN'
        ? 'Customer-owned sound recordings sent for digitisation, not to be returned (donated or recycled)'
        : 'Customer-owned sound recordings sent for digitisation, to be returned';
  return {
    contents_type: input.customsCase && input.leg === 'RETURN' ? 'returned_goods' : 'other',
    contents_explanation: (input.procedure ? `${explanation}. ${input.procedure}` : explanation).slice(0, 255),
    customs_certify: true,
    customs_signer: input.signer.slice(0, 60),
    eel_pfc: 'NOEEI 30.37(a)',
    non_delivery_option: 'return',
    restriction_type: 'none',
    customs_items: media.map((line) => {
      const info = MEDIA_CUSTOMS[line.sku];
      return {
        description: info.description,
        quantity: line.quantity,
        value: Math.round(perItemUsd * line.quantity * 100) / 100,
        weight: round1(((info.gramsEach * line.quantity) / 1000) * OZ_PER_KG),
        hs_tariff_number: info.hs,
        origin_country: input.fromCountry,
        code: line.sku,
      };
    }),
  };
}

// ── Rates ──────────────────────────────────────────────────────────────────
// A lab may restrict the services (Admin > Labs, "DHLExpress" or
// "DHLExpress:ExpressWorldwideNonDoc" or a bare service name); empty = all.
export function rateAllowed(rate: { carrier: string; service: string }, allowed: string[]): boolean {
  if (!allowed.length) return true;
  const carrier = rate.carrier.toLowerCase();
  const service = rate.service.toLowerCase();
  return allowed.some((entry) => {
    const [a, b] = entry.toLowerCase().split(':').map((part) => part.trim());
    if (b) return a === carrier && b === service;
    return a === carrier || a === service;
  });
}

export function rateCents(rate: { rate: string }): number {
  const value = Number(rate.rate);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 100) : 0;
}

// The cheapest few allowed services, one per carrier+service.
export function pickRates(rates: EpRate[], allowed: string[], max = MAX_OPTIONS_PER_LEG): EpRate[] {
  const seen = new Set<string>();
  return rates
    .filter((rate) => rateCents(rate) > 0 && rateAllowed(rate, allowed))
    .sort((a, b) => rateCents(a) - rateCents(b))
    .filter((rate) => {
      const key = `${rate.carrier}:${rate.service}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, max);
}

const CARRIER_NAMES: Record<string, string> = {
  DHLExpress: 'DHL Express',
  DhlEcs: 'DHL eCommerce',
  USPS: 'USPS',
  UPS: 'UPS',
  UPSDAP: 'UPS',
  FedEx: 'FedEx',
  FedExDefault: 'FedEx',
  SwissPost: 'Swiss Post',
  CanadaPost: 'Canada Post',
};
const SERVICE_NAMES: Record<string, string> = {
  ExpressWorldwideNonDoc: 'Express Worldwide',
  ExpressWorldwide: 'Express Worldwide',
  DomesticExpress: 'Domestic Express',
  EconomySelectNonDoc: 'Economy Select',
  GroundAdvantage: 'Ground Advantage',
  FEDEX_GROUND: 'Ground',
  FEDEX_2_DAY: '2Day',
  FEDEX_EXPRESS_SAVER: 'Express Saver',
  // Swiss Post product names are written as one word.
  PostPacPriority: 'PostPac Priority',
  PostPacEconomy: 'PostPac Economy',
  PostPacPriorityInternational: 'PostPac International Priority',
  PostPacEconomyInternational: 'PostPac International Economy',
};

export function carrierName(carrier: string): string {
  return CARRIER_NAMES[carrier] ?? carrier;
}

export function serviceName(service: string): string {
  if (SERVICE_NAMES[service]) return SERVICE_NAMES[service];
  return service
    .replace(/^FEDEX_/, '')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function rateLabel(carrier: string, service: string): string {
  return `${carrierName(carrier)} ${serviceName(service)}`;
}

// Same addresses + items + options -> same hash: rates are reused for a
// few minutes instead of asking EasyPost again on every keystroke.
export function shippingHash(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

// ── Pickup and retries ─────────────────────────────────────────────────────
// The courier comes on the chosen day during business hours, in the
// pickup address's local time.
export function pickupWindow(date: string): { min: string; max: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ShippingInputError('Invalid pickup date.');
  return { min: `${date} 09:00:00`, max: `${date} 17:00:00` };
}

export function nextRetryAt(attempts: number, now = new Date()): Date | null {
  if (attempts >= MAX_SHIPPING_ATTEMPTS) return null;
  const minutes = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)] ?? 5;
  return new Date(now.getTime() + minutes * 60_000);
}

// EasyPost insurance is in USD.
export function insuranceUsd(declaredValueUsdCents: number): string | null {
  return declaredValueUsdCents > 0 ? (declaredValueUsdCents / 100).toFixed(2) : null;
}

// ── Tracking ───────────────────────────────────────────────────────────────
const TRACKER_STATUS: Record<string, string> = {
  pre_transit: 'PICKUP_BOOKED',
  in_transit: 'IN_TRANSIT',
  out_for_delivery: 'OUT_FOR_DELIVERY',
  available_for_pickup: 'EXCEPTION',
  delivered: 'DELIVERED',
  return_to_sender: 'RETURNED',
  failure: 'EXCEPTION',
  error: 'EXCEPTION',
  cancelled: 'CANCELLED',
};

export function shipmentStatusFor(trackerStatus: string): string | null {
  return TRACKER_STATUS[trackerStatus] ?? null;
}

export const SHIPMENT_STATUS_LABELS: Record<string, string> = {
  CREATED: 'Label being prepared',
  LABEL_PURCHASED: 'Label ready',
  PICKUP_BOOKED: 'Pickup booked',
  IN_TRANSIT: 'In transit',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  EXCEPTION: 'Delivery problem',
  RETURNED: 'Returned to sender',
  CANCELLED: 'Cancelled',
};

// The order status a tracker update moves the order to, or null.
export function orderStatusAfterTracking(direction: Leg, shipmentStatus: string, orderStatus: string): string | null {
  if (direction === 'INBOUND') {
    // LABEL_READY: a Swiss pilot order whose prepaid label the customer has
    // not handed in yet (no pickup is ever booked for those).
    const awaiting = orderStatus === 'PICKUP_BOOKED' || orderStatus === 'LABEL_READY';
    if ((shipmentStatus === 'IN_TRANSIT' || shipmentStatus === 'OUT_FOR_DELIVERY') && awaiting) return 'IN_TRANSIT';
    if (shipmentStatus === 'DELIVERED' && (awaiting || orderStatus === 'IN_TRANSIT')) return 'RECEIVED';
    return null;
  }
  if (shipmentStatus === 'DELIVERED' && orderStatus === 'RETURN_SHIPPED') return 'COMPLETED';
  return null;
}

export function isException(shipmentStatus: string): boolean {
  return shipmentStatus === 'EXCEPTION' || shipmentStatus === 'RETURNED';
}
