import {
  RouteInputError,
  dropOffLink,
  evaluateCheck,
  importChargesEstimate,
  requiredChecks,
  routeBlockers,
  routeQuoteHash,
  validateRouteInput,
  type Route,
} from '../lib/digitisationRoutes';

// Shipping routes (docs/plans/digitisation-service.md, "Drop-off shipping"):
// the configuration and go-live rules, without database or carrier.

const lab = { code: 'CH', country: 'CH', enabled: true, street1: 'Labstrasse 1', postalCode: '8001', city: 'Zürich', phone: '+41 44 000 00 00', email: 'lab@example.test' };
const at = new Date('2027-01-10T10:00:00Z');
const live = (extra: Record<string, unknown>) => ({ mode: 'LIVE', ...extra });

function route(extra: Partial<Route> = {}): Route {
  return {
    id: 'route-ch-in',
    market: 'CH',
    direction: 'INBOUND',
    labCode: 'CH',
    enabled: false,
    provider: 'EASYPOST',
    carrierAccountIds: ['ca_swisspost_apollon'],
    carrier: 'SwissPost',
    service: 'PostPacPriority',
    rateCurrency: 'CHF',
    providerOptions: {},
    customsProcedure: null,
    importChargesPayer: null,
    importCharges: null,
    dropOff: { finder: 'LINK', carrierName: 'Swiss Post', url: 'https://places.post.ch/?q={postalCode}' },
    checks: {},
    ...extra,
  };
}

function passedChecks(r: Route) {
  return {
    RATE: evaluateCheck(r, 'RATE', live({ amountCents: 1050, portalAmountCents: 1050, currency: 'CHF' }), 'admin', at),
    LABEL: evaluateCheck(r, 'LABEL', live({ trackingCode: '990012345612345678', printable: true }), 'admin', at),
    DROPOFF: evaluateCheck(r, 'DROPOFF', live({ trackingCode: '990012345612345678', location: 'Post 8001 Zürich', accepted: true, firstScanAt: '2027-01-11T09:12:00Z' }), 'admin', at),
  };
}

describe('shipping routes: go-live gate', () => {
  it('keeps an unchecked route off and says why', () => {
    const blockers = routeBlockers(route(), lab);
    expect(blockers).toEqual(['The RATE check has not been run.', 'The LABEL check has not been run.', 'The DROPOFF check has not been run.']);
  });

  it('opens a domestic route only after price, label and drop-off passed live', () => {
    const r = route();
    expect(routeBlockers({ ...r, checks: passedChecks(r) }, lab)).toEqual([]);
    // The final invoice is reported, not required.
    expect(requiredChecks(r)).toEqual(['RATE', 'LABEL', 'DROPOFF']);
    expect(requiredChecks({ direction: 'RETURN' })).toEqual(['RATE', 'LABEL']);
  });

  it('refuses checks run in test mode or that failed', () => {
    const r = route();
    const checks = passedChecks(r);
    const testRate = evaluateCheck(r, 'RATE', { mode: 'TEST', amountCents: 1050, portalAmountCents: 1050, currency: 'CHF' }, 'admin', at);
    expect(routeBlockers({ ...r, checks: { ...checks, RATE: testRate } }, lab)).toEqual(['The RATE check was only run in test mode.']);
    const wrongCurrency = evaluateCheck(r, 'RATE', live({ amountCents: 1050, portalAmountCents: 1050, currency: 'EUR' }), 'admin', at);
    expect(wrongCurrency.passed).toBe(false);
    expect(routeBlockers({ ...r, checks: { ...checks, RATE: wrongCurrency } }, lab)).toEqual(['The RATE check did not pass.']);
  });

  it('compares the account rate with the carrier portal', () => {
    const r = route();
    expect(evaluateCheck(r, 'RATE', live({ amountCents: 1055, portalAmountCents: 1050, currency: 'CHF' }), null, at).passed).toBe(true);
    expect(evaluateCheck(r, 'RATE', live({ amountCents: 1200, portalAmountCents: 1050, currency: 'CHF' }), null, at).passed).toBe(false);
    // No portal price entered: not verified.
    expect(evaluateCheck(r, 'RATE', live({ amountCents: 1050, currency: 'CHF' }), null, at).passed).toBe(false);
    expect(() => evaluateCheck(r, 'RATE', live({ amountCents: 0, currency: 'CHF' }), null, at)).toThrow(RouteInputError);
  });

  it('needs a carrier scan, not just a counter that took the parcel', () => {
    const r = route();
    expect(evaluateCheck(r, 'DROPOFF', live({ trackingCode: 'X', location: 'Post office', accepted: true }), null, at).passed).toBe(false);
    expect(evaluateCheck(r, 'DROPOFF', live({ trackingCode: 'X', location: 'Post office', accepted: false, firstScanAt: '2027-01-11T09:00:00Z' }), null, at).passed).toBe(false);
    expect(evaluateCheck(r, 'LABEL', live({ trackingCode: 'X', printable: false }), null, at).passed).toBe(false);
  });

  it('reports the final invoice against the quote', () => {
    const r = route();
    expect(evaluateCheck(r, 'INVOICE', live({ invoicedCents: 1050, quotedCents: 1050, currency: 'CHF' }), null, at)).toMatchObject({ passed: true, adjustmentCents: 0 });
    expect(evaluateCheck(r, 'INVOICE', live({ invoicedCents: 1190, quotedCents: 1050, currency: 'CHF' }), null, at)).toMatchObject({ passed: false, adjustmentCents: 140 });
  });

  it('needs a confirmed customs procedure, payer and estimate for cross-border routes', () => {
    const de = route({ id: 'route-de-in', market: 'DE', rateCurrency: 'CHF', carrierAccountIds: ['ca_ups_ch'], carrier: 'UPS', service: 'Standard' });
    const blockers = routeBlockers({ ...de, checks: passedChecks(de) }, lab);
    expect(blockers).toEqual(['Cross-border: the customs procedure is not confirmed.', 'Cross-border: who pays import charges is not confirmed.']);
    const configured = { ...de, customsProcedure: 'Temporary importation for processing, DAP', importChargesPayer: 'CUSTOMER_AT_CHECKOUT' };
    expect(routeBlockers({ ...configured, checks: passedChecks(de) }, lab)).toEqual(['Cross-border: no import charges estimate is set.']);
    expect(routeBlockers({ ...configured, importCharges: { taxPercent: 8.1, brokerageCents: 1500, currency: 'CHF' }, checks: passedChecks(de) }, lab)).toEqual([]);
  });

  it('refuses routes without account, service, currency, drop-off finder or a working provider', () => {
    const bare = route({ carrierAccountIds: [], carrier: null, service: null, rateCurrency: null, dropOff: null, provider: 'UPS' });
    expect(routeBlockers(bare, { ...lab, enabled: false })).toEqual(
      expect.arrayContaining([
        'Lab CH is closed.',
        'No UPS adapter exists yet.',
        'No carrier account is set.',
        'No carrier service is set.',
        'The currency the account bills in is not set.',
        'No drop-off finder is set for customers.',
      ]),
    );
    expect(routeBlockers(route(), null)).toContain('Lab CH does not exist.');
  });
});

describe('shipping routes: charges, drop-off and quote identity', () => {
  it('estimates import charges apart from transport, in the order currency', () => {
    const r = { importChargesPayer: 'CUSTOMER_AT_CHECKOUT', importCharges: { taxPercent: 8.1, dutyPercent: 0, brokerageCents: 1500, currency: 'CHF' } };
    const toEur = (cents: number, from: string) => (from === 'CHF' ? Math.round(cents * 1.05) : cents);
    // 8.1% of EUR 200 = 16.20, plus CHF 15 brokerage = EUR 15.75
    expect(importChargesEstimate(r, 20000, toEur)).toEqual({ amountCents: 1620 + 1575, payer: 'CUSTOMER_AT_CHECKOUT', charged: true });
    expect(importChargesEstimate({ ...r, importChargesPayer: 'CUSTOMER_ON_DELIVERY' }, 20000, toEur)?.charged).toBe(false);
    expect(importChargesEstimate({ ...r, importChargesPayer: 'LAB' }, 20000, toEur)).toBeNull();
    expect(importChargesEstimate({ ...r, importCharges: null }, 20000, toEur)).toBeNull();
  });

  it('links the customer to drop-off points near them, https only', () => {
    expect(dropOffLink(route(), { postalCode: '8001', country: 'CH' })).toEqual({ eligible: true, carrierName: 'Swiss Post', url: 'https://places.post.ch/?q=8001', locations: [] });
    expect(dropOffLink(route({ dropOff: null }), { postalCode: '8001', country: 'CH' }).eligible).toBe(false);
    expect(dropOffLink(route({ dropOff: { url: 'http://insecure.example/{postalCode}' } }), { postalCode: '8001', country: 'CH' }).eligible).toBe(false);
  });

  it('changes the quote identity with any input that changes the price', () => {
    const base = { routeId: 'r', carrierAccountIds: ['a', 'b'], service: 'SwissPost:PostPacPriority', from: { zip: '8001' }, to: { zip: '3000' }, parcel: { weightKg: 3 }, declaredValueCents: 10000, currency: 'CHF' };
    const hash = routeQuoteHash(base);
    expect(routeQuoteHash({ ...base, carrierAccountIds: ['b', 'a'] })).toBe(hash);
    for (const change of [{ parcel: { weightKg: 9 } }, { declaredValueCents: 20000 }, { from: { zip: '8002' } }, { service: 'SwissPost:PostPacEconomy' }, { carrierAccountIds: ['a'] }, { currency: 'EUR' }]) {
      expect(routeQuoteHash({ ...base, ...change })).not.toBe(hash);
    }
  });

  it('validates the admin input of a route', () => {
    const clean = validateRouteInput({ carrierAccountIds: [' ca_1 ', ''], carrier: 'UPS', service: 'Standard', rateCurrency: 'chf', providerOptions: '{"incoterm":"DAP"}', importCharges: '{"taxPercent":8.1}', importChargesPayer: 'CUSTOMER_AT_CHECKOUT', dropOff: { carrierName: 'UPS', url: 'https://www.ups.com/dropoff?loc={postalCode}' } });
    expect(clean).toMatchObject({ carrierAccountIds: ['ca_1'], rateCurrency: 'CHF', providerOptions: { incoterm: 'DAP' }, importCharges: { taxPercent: 8.1 } });
    expect(() => validateRouteInput({ provider: 'DHL' })).toThrow('Unknown provider');
    expect(() => validateRouteInput({ importChargesPayer: 'NOBODY' })).toThrow('payer');
    expect(() => validateRouteInput({ dropOff: { url: 'http://x' } })).toThrow('https');
    expect(() => validateRouteInput({ providerOptions: '{bad' })).toThrow('valid JSON');
  });
});
