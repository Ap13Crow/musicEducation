import { DEFAULT_RULES, computeQuote, priceTable } from '../lib/digitisationPricing';
import { checkoutTotals } from '../lib/digitisationOrders';
import {
  MAX_SHIPPING_ATTEMPTS,
  courierPhone,
  customsFor,
  isException,
  nextRetryAt,
  orderStatusAfterTracking,
  parcelFor,
  pickRates,
  pickupWindow,
  rateAllowed,
  rateLabel,
  shipmentStatusFor,
} from '../lib/digitisationShipping';
import { signEasyPostBody, verifyEasyPostSignature } from '../lib/shipping/easypost';
import { convertCents, parseEcbXml } from '../lib/fxRates';

const rate = (carrier: string, service: string, value: string, id = `${carrier}-${service}-${value}`) => ({ id, carrier, service, rate: value, currency: 'USD', delivery_days: 2 });

describe('digitisation shipping', () => {
  it('picks the smallest parcel preset that holds the items, in inches and ounces', () => {
    const presets = [
      { name: 'Big', maxItems: 40, lengthCm: 50, widthCm: 40, heightCm: 40, weightKg: 12 },
      { name: 'Small', maxItems: 10, lengthCm: 35, widthCm: 35, heightCm: 15, weightKg: 3 },
    ];
    const small = parcelFor(presets, 8)!;
    expect(small.preset.name).toBe('Small');
    expect(small.parcel).toEqual({ length: 13.8, width: 13.8, height: 5.9, weight: 105.8 });
    expect(parcelFor(presets, 25)!.preset.name).toBe('Big');
    expect(parcelFor(presets, 41)).toBeNull();
    // No presets yet: the defaults apply.
    expect(parcelFor([], 5)!.preset.name).toBe('Small box');
  });

  it('declares customs only between countries, with at least 1 USD per item', () => {
    const media = [{ sku: 'VINYL_LP', quantity: 2 }, { sku: 'CASSETTE', quantity: 3 }, { sku: 'RESTORATION', quantity: 2 }];
    expect(customsFor({ fromCountry: 'US', toCountry: 'US', leg: 'INBOUND', media, declaredValueUsdCents: 0, signer: 'Ann' })).toBeNull();
    const customs = customsFor({ fromCountry: 'FR', toCountry: 'CH', leg: 'INBOUND', media, declaredValueUsdCents: 0, signer: 'Ann' })!;
    expect(customs.contents_type).toBe('other');
    expect(customs.non_delivery_option).toBe('return');
    expect(customs.customs_items.map((item) => [item.code, item.quantity, item.value, item.hs_tariff_number, item.origin_country])).toEqual([
      ['VINYL_LP', 2, 2, '852380', 'FR'],
      ['CASSETTE', 3, 3, '852329', 'FR'],
    ]);
    const valued = customsFor({ fromCountry: 'CH', toCountry: 'GB', leg: 'RETURN', media, declaredValueUsdCents: 50000, signer: 'Lab' })!;
    expect(valued.customs_items.map((item) => item.value)).toEqual([200, 300]);
    expect(valued.contents_explanation).toMatch(/returned after digitisation/);
  });

  it('offers the cheapest allowed services, one per carrier and service', () => {
    const rates = [
      rate('FedExDefault', 'FEDEX_GROUND', '18.24'),
      rate('USPS', 'GroundAdvantage', '11.17'),
      rate('USPS', 'GroundAdvantage', '12.00', 'dup'),
      rate('USPS', 'Express', '77.59'),
      rate('DHLExpress', 'ExpressWorldwideNonDoc', '81.09'),
      rate('USPS', 'Priority', '0'),
    ];
    expect(pickRates(rates, []).map((entry) => entry.id)).toEqual(['USPS-GroundAdvantage-11.17', 'FedExDefault-FEDEX_GROUND-18.24', 'USPS-Express-77.59', 'DHLExpress-ExpressWorldwideNonDoc-81.09']);
    expect(pickRates(rates, ['DHLExpress']).map((entry) => entry.carrier)).toEqual(['DHLExpress']);
    expect(pickRates(rates, ['usps:express', 'FEDEX_GROUND']).map((entry) => entry.service)).toEqual(['FEDEX_GROUND', 'Express']);
    expect(rateAllowed({ carrier: 'UPS', service: 'Ground' }, ['USPS'])).toBe(false);
  });

  it('gives couriers plain phone numbers', () => {
    expect(courierPhone('+1 (310) 555-1234', 'US')).toBe('3105551234');
    expect(courierPhone('310.555.1234', 'US')).toBe('3105551234');
    expect(courierPhone('+41 44 123 45 67', 'CH')).toBe('+41441234567');
    expect(courierPhone('0041 44 123 45 67', 'CH')).toBe('+41441234567');
    expect(courierPhone('044 123 45 67', 'CH')).toBe('0441234567');
  });

  it('names carriers and services for customers', () => {
    expect(rateLabel('DHLExpress', 'ExpressWorldwideNonDoc')).toBe('DHL Express Express Worldwide');
    expect(rateLabel('USPS', 'GroundAdvantage')).toBe('USPS Ground Advantage');
    expect(rateLabel('FedExDefault', 'FEDEX_2_DAY')).toBe('FedEx 2Day');
    expect(rateLabel('FedExDefault', 'PRIORITY_OVERNIGHT')).toBe('FedEx Priority Overnight');
  });

  it('moves orders along with the tracker and flags delivery problems', () => {
    expect(shipmentStatusFor('in_transit')).toBe('IN_TRANSIT');
    expect(shipmentStatusFor('nonsense')).toBeNull();
    expect(orderStatusAfterTracking('INBOUND', 'IN_TRANSIT', 'PICKUP_BOOKED')).toBe('IN_TRANSIT');
    expect(orderStatusAfterTracking('INBOUND', 'DELIVERED', 'IN_TRANSIT')).toBe('RECEIVED');
    expect(orderStatusAfterTracking('INBOUND', 'DELIVERED', 'PICKUP_BOOKED')).toBe('RECEIVED');
    // Never backwards, never for orders already further along.
    expect(orderStatusAfterTracking('INBOUND', 'IN_TRANSIT', 'RECEIVED')).toBeNull();
    expect(orderStatusAfterTracking('INBOUND', 'DELIVERED', 'IN_PROGRESS')).toBeNull();
    expect(orderStatusAfterTracking('RETURN', 'DELIVERED', 'RETURN_SHIPPED')).toBe('COMPLETED');
    expect(orderStatusAfterTracking('RETURN', 'IN_TRANSIT', 'RETURN_SHIPPED')).toBeNull();
    expect(isException(shipmentStatusFor('failure')!)).toBe(true);
    expect(isException(shipmentStatusFor('return_to_sender')!)).toBe(true);
    expect(isException('DELIVERED')).toBe(false);
  });

  it('retries the booking with growing pauses, then stops', () => {
    const now = new Date('2026-12-07T10:00:00Z');
    expect(nextRetryAt(1, now)!.toISOString()).toBe('2026-12-07T10:05:00.000Z');
    expect(nextRetryAt(3, now)!.toISOString()).toBe('2026-12-07T11:00:00.000Z');
    expect(nextRetryAt(MAX_SHIPPING_ATTEMPTS, now)).toBeNull();
    expect(pickupWindow('2026-12-09')).toEqual({ min: '2026-12-09 09:00:00', max: '2026-12-09 17:00:00' });
    expect(() => pickupWindow('tomorrow')).toThrow();
  });

  it('accepts only webhook bodies signed with the secret', () => {
    const body = Buffer.from(JSON.stringify({ description: 'tracker.updated', result: { status: 'in_transit' } }));
    const header = signEasyPostBody(body, 'wh-secret');
    expect(header.startsWith('hmac-sha256-hex=')).toBe(true);
    expect(verifyEasyPostSignature(body, header, 'wh-secret')).toBe(true);
    expect(verifyEasyPostSignature(body, header, 'other')).toBe(false);
    expect(verifyEasyPostSignature(Buffer.from(body.toString().replace('in_transit', 'delivered')), header, 'wh-secret')).toBe(false);
    expect(verifyEasyPostSignature(body, undefined, 'wh-secret')).toBe(false);
  });

  it('converts courier prices with ECB rates', () => {
    const table = parseEcbXml("<Cube currency='USD' rate='1.0500'/><Cube currency='CHF' rate='0.9300'/><Cube currency='GBP' rate='0.8400'/>");
    expect(table).toEqual({ EUR: 1, USD: 1.05, CHF: 0.93, GBP: 0.84 });
    expect(convertCents(10500, 'USD', 'EUR', table)).toBe(10000);
    expect(convertCents(10000, 'USD', 'CHF', table)).toBe(8858);
    expect(convertCents(1234, 'GBP', 'GBP', table)).toBe(1234);
    expect(() => convertCents(100, 'JPY', 'USD', table)).toThrow();
  });

  it('charges the chosen live courier rates instead of the estimate', () => {
    const table = priceTable([{ sku: 'VINYL_LP', currency: 'USD', amountCents: 3600 }, { sku: 'HANDLING', currency: 'USD', amountCents: 1500 }]);
    const quote = computeQuote({ country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 2 }] }, table, DEFAULT_RULES);
    const live = checkoutTotals(quote, {
      labCountry: 'US',
      originals: 'RETURN',
      declaredValueCents: 0,
      insured: false,
      rules: DEFAULT_RULES,
      shipping: { inbound: { amountCents: 1173, label: 'USPS Ground Advantage' }, ret: { amountCents: 1915, label: 'FedEx Ground' } },
    });
    expect(live.shippingEstimated).toBe(false);
    expect(live.extraLines.map((line) => [line.sku, line.totalCents, line.label])).toEqual([
      ['SHIPPING_INBOUND', 1173, 'Prepaid label to our studio (USPS Ground Advantage), you drop the parcel off'],
      ['SHIPPING_RETURN', 1915, 'Return postage for your originals (FedEx Ground)'],
    ]);
    expect(live.totalCents).toBe(quote.totalCents + 1173 + 1915);
    // Return chosen but not priced yet: still an estimate.
    const partial = checkoutTotals(quote, { labCountry: 'US', originals: 'RETURN', declaredValueCents: 0, insured: false, rules: DEFAULT_RULES, shipping: { inbound: { amountCents: 1173, label: 'x' }, ret: null } });
    expect(partial.shippingEstimated).toBe(true);
  });
});

describe('Carrier service names', () => {
  it('writes Swiss Post products as Swiss Post does', () => {
    expect(rateLabel('SwissPost', 'PostPacPriority')).toBe('Swiss Post PostPac Priority');
  });
});
