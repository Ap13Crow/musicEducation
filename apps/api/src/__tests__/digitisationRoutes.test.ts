import {
  RouteInputError,
  customsCaseFor,
  customsCaseStatus,
  dropOffLink,
  hasPhysicalCopies,
  hasWetCleaned,
  routeCheckNames,
  evaluateCheck,
  importChargesEstimate,
  requiredChecks,
  routeBlockers,
  routeQuoteHash,
  validateCustoms,
  validateRouteInput,
  type CheckName,
  type Route,
} from '../lib/digitisationRoutes';

// Shipping routes (docs/plans/digitisation-service.md, "Drop-off shipping"):
// the configuration and go-live rules, without database or carrier.

const lab = { code: 'CH', country: 'CH', enabled: true, street1: 'Labstrasse 1', postalCode: '8001', city: 'Zürich', phone: '+41 44 000 00 00', email: 'lab@example.test' };
const at = new Date('2027-01-10T10:00:00Z');
const live = (extra: Record<string, unknown>) => ({ mode: 'LIVE', ...extra });
const opts = (crossBorder = false) => ({ by: 'admin', crossBorder, now: at });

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
    customs: {},
    dropOff: { finder: 'LINK', carrierName: 'Swiss Post', url: 'https://places.post.ch/?q={postalCode}' },
    checks: {},
    ...extra,
  };
}

// Swiss import of originals that come back (temporary) and that stay (definitive).
const temporary = { procedure: 'Temporary importation for processing (inward processing), DAP', payer: 'CUSTOMER_AT_CHECKOUT', dutyPercent: 0, taxPercent: 0.5, brokerageCents: 1500, currency: 'CHF', exemption: 'Inward processing', conditions: 'Re-export within the deadline, bill of entry discharged' };
const definitive = { procedure: 'Definitive import, DAP', payer: 'CUSTOMER_AT_CHECKOUT', dutyPercent: 0, taxPercent: 8.1, brokerageCents: 1500, currency: 'CHF' };
const deCustoms = validateCustoms({ RETURN: temporary, NO_RETURN: definitive });

const invoice = (extra: Record<string, unknown> = {}) =>
  live({ invoiceRef: 'INV-1', quotedCents: 1050, currency: 'CHF', lines: [{ kind: 'TRANSPORT', amountCents: 980 }, { kind: 'FUEL', amountCents: 70 }], ...extra });
const cleared = (extra: Record<string, unknown> = {}) =>
  live({ entryRef: 'CH-ZOLL-123', evidence: 'Bill of entry and broker invoice', declaredValueCents: 20000, currency: 'CHF', dutyCents: 0, taxCents: 100, brokerageCents: 1500, payer: 'CUSTOMER_AT_CHECKOUT', procedure: temporary.procedure, conditionsMet: true, ...extra });

function passedChecks(r: Route, crossBorder = false) {
  const checks: Partial<Record<CheckName, any>> = {
    RATE: evaluateCheck(r, 'RATE', live({ amountCents: 1050, portalAmountCents: 1050, currency: 'CHF' }), opts(crossBorder)),
    LABEL: evaluateCheck(r, 'LABEL', live({ trackingCode: '990012345612345678', printable: true }), opts(crossBorder)),
    INVOICE: evaluateCheck(r, 'INVOICE', invoice(crossBorder ? { lines: [{ kind: 'TRANSPORT', amountCents: 1050 }, { kind: 'DUTY', amountCents: 0 }, { kind: 'IMPORT_TAX', amountCents: 100 }, { kind: 'BROKERAGE', amountCents: 1500 }] } : {}), opts(crossBorder)),
  };
  if (r.direction === 'INBOUND') checks.DROPOFF = evaluateCheck(r, 'DROPOFF', live({ trackingCode: '990012345612345678', location: 'Post 8001 Zürich', accepted: true, firstScanAt: '2027-01-11T09:12:00Z' }), opts(crossBorder));
  if (crossBorder) {
    checks.CUSTOMS_RETURN = evaluateCheck(r, 'CUSTOMS_RETURN', cleared(), opts(true));
    if (r.direction === 'INBOUND') checks.CUSTOMS_NO_RETURN = evaluateCheck(r, 'CUSTOMS_NO_RETURN', cleared({ procedure: definitive.procedure, taxCents: 1620, conditionsMet: false }), opts(true));
  }
  return checks;
}

describe('shipping routes: go-live gate', () => {
  it('keeps an unchecked route off and says why', () => {
    expect(routeBlockers(route(), lab)).toEqual(['The RATE check has not been run.', 'The LABEL check has not been run.', 'The DROPOFF check has not been run.', 'The INVOICE check has not been run.']);
  });

  it('needs the final invoice reconciled, besides price, label and drop-off', () => {
    const r = route();
    expect(requiredChecks(r, false)).toEqual(['RATE', 'LABEL', 'DROPOFF', 'INVOICE']);
    expect(requiredChecks({ direction: 'RETURN' }, false)).toEqual(['RATE', 'LABEL', 'INVOICE']);
    // Inbound customs cases open their own options; a return route needs its clearance.
    expect(requiredChecks(r, true)).toEqual(['RATE', 'LABEL', 'DROPOFF', 'INVOICE']);
    expect(routeCheckNames(r, true)).toEqual(['RATE', 'LABEL', 'DROPOFF', 'INVOICE', 'CUSTOMS_RETURN', 'CUSTOMS_NO_RETURN']);
    expect(requiredChecks({ direction: 'RETURN' }, true)).toEqual(['RATE', 'LABEL', 'INVOICE', 'CUSTOMS_RETURN']);
    const { INVOICE, ...withoutInvoice } = passedChecks(r);
    expect(INVOICE.passed).toBe(true);
    expect(routeBlockers({ ...r, checks: withoutInvoice }, lab)).toEqual(['The INVOICE check has not been run.']);
    expect(routeBlockers({ ...r, checks: passedChecks(r) }, lab)).toEqual([]);
  });

  it('refuses checks run in test mode or that failed', () => {
    const r = route();
    const checks = passedChecks(r);
    const testRate = evaluateCheck(r, 'RATE', { mode: 'TEST', amountCents: 1050, portalAmountCents: 1050, currency: 'CHF' }, opts());
    expect(routeBlockers({ ...r, checks: { ...checks, RATE: testRate } }, lab)).toEqual(['The RATE check was only run in test mode.']);
    const wrongCurrency = evaluateCheck(r, 'RATE', live({ amountCents: 1050, portalAmountCents: 1050, currency: 'EUR' }), opts());
    expect(wrongCurrency.passed).toBe(false);
    expect(routeBlockers({ ...r, checks: { ...checks, RATE: wrongCurrency } }, lab)).toEqual(['The RATE check did not pass.']);
  });

  it('compares the account rate with the carrier portal', () => {
    const r = route();
    expect(evaluateCheck(r, 'RATE', live({ amountCents: 1055, portalAmountCents: 1050, currency: 'CHF' }), opts()).passed).toBe(true);
    expect(evaluateCheck(r, 'RATE', live({ amountCents: 1200, portalAmountCents: 1050, currency: 'CHF' }), opts()).passed).toBe(false);
    expect(evaluateCheck(r, 'RATE', live({ amountCents: 1050, currency: 'CHF' }), opts()).passed).toBe(false);
    expect(() => evaluateCheck(r, 'RATE', live({ amountCents: 0, currency: 'CHF' }), opts())).toThrow(RouteInputError);
  });

  it('needs a carrier scan, not just a counter that took the parcel', () => {
    const r = route();
    expect(evaluateCheck(r, 'DROPOFF', live({ trackingCode: 'X', location: 'Post office', accepted: true }), opts()).passed).toBe(false);
    expect(evaluateCheck(r, 'DROPOFF', live({ trackingCode: 'X', location: 'Post office', accepted: false, firstScanAt: '2027-01-11T09:00:00Z' }), opts()).passed).toBe(false);
    expect(evaluateCheck(r, 'LABEL', live({ trackingCode: 'X', printable: false }), opts()).passed).toBe(false);
  });

  it('opens each customs option only once its treatment is confirmed by a clearance', () => {
    const de = route({ id: 'route-de-in', market: 'DE', carrierAccountIds: ['ca_ups_ch'], carrier: 'UPS', service: 'Standard' });
    expect(routeBlockers({ ...de, checks: passedChecks(de) }, lab)).toEqual(['Cross-border: no customs treatment is set for either case (originals returned, no return).']);
    const configured = { ...de, customs: deCustoms };
    // Treatments set but no clearance: returning originals is not assumed to qualify for temporary import.
    expect(routeBlockers({ ...configured, checks: passedChecks(de) }, lab)).toEqual(['Cross-border: no customs case is confirmed yet (CUSTOMS_RETURN or CUSTOMS_NO_RETURN).']);
    expect(customsCaseStatus({ ...configured, checks: passedChecks(de) }, 'RETURN', { wetCleaned: false })).toEqual({ open: false, reason: 'NOT_CONFIRMED' });
    // Only the no-return clearance: the route opens, the return option stays closed.
    const { CUSTOMS_RETURN, ...onlyNoReturn } = passedChecks(configured, true);
    expect(CUSTOMS_RETURN.passed).toBe(true);
    const opened = { ...configured, checks: onlyNoReturn };
    expect(routeBlockers(opened, lab)).toEqual([]);
    expect(customsCaseStatus(opened, 'NO_RETURN', { wetCleaned: false }).open).toBe(true);
    expect(customsCaseStatus(opened, 'RETURN', { wetCleaned: false })).toEqual({ open: false, reason: 'NOT_CONFIRMED' });
    // A test-mode clearance confirms nothing; admin trials on the TEST key may try the option.
    const testOnly = { ...configured, checks: { ...onlyNoReturn, CUSTOMS_RETURN: evaluateCheck(configured, 'CUSTOMS_RETURN', { ...cleared(), mode: 'TEST' }, opts(true)) } };
    expect(customsCaseStatus(testOnly, 'RETURN', { wetCleaned: false }).open).toBe(false);
    expect(customsCaseStatus(testOnly, 'RETURN', { wetCleaned: false, trial: true }).open).toBe(true);
    // A return route only carries the returned originals, and needs that clearance to open.
    const back = { ...configured, id: 'route-de-ret', direction: 'RETURN', dropOff: null };
    expect(() => evaluateCheck(back, 'CUSTOMS_NO_RETURN', cleared(), opts(true))).toThrow('has no "no return" case');
    const { CUSTOMS_RETURN: _cleared, ...backWithout } = passedChecks(back, true);
    expect(routeBlockers({ ...back, checks: backWithout }, lab)).toEqual(['The CUSTOMS_RETURN check has not been run.']);
  });

  it('keeps wet-cleaned records out of the return option until a treatment and a clearance cover them', () => {
    expect(hasWetCleaned([{ sku: 'CASSETTE', quantity: 2 }])).toBe(false);
    expect(hasWetCleaned([{ sku: 'VINYL_LP', quantity: 1 }])).toBe(true);
    expect(hasWetCleaned([{ sku: 'VINYL_SINGLE', quantity: 1 }])).toBe(true);
    expect(hasPhysicalCopies([{ sku: 'CASSETTE', quantity: 1 }, { sku: 'HANDLING', quantity: 1 }])).toBe(false);
    expect(hasPhysicalCopies([{ sku: 'USB_STICK', quantity: 1 }])).toBe(true);
    expect(hasPhysicalCopies([{ sku: 'CD_COPY', quantity: 2 }])).toBe(true);
    const de = route({ market: 'DE', customs: deCustoms });
    const checks = passedChecks(de, true);
    expect(customsCaseStatus({ ...de, checks }, 'RETURN', { wetCleaned: false }).open).toBe(true);
    expect(customsCaseStatus({ ...de, checks }, 'RETURN', { wetCleaned: true })).toEqual({ open: false, reason: 'WET_CLEANED' });
    // Kept originals are not re-exported: cleaning does not matter for that case.
    expect(customsCaseStatus({ ...de, checks }, 'NO_RETURN', { wetCleaned: true }).open).toBe(true);
    const covering = { ...de, customs: validateCustoms({ RETURN: { ...temporary, wetCleaned: true }, NO_RETURN: definitive }) };
    // The treatment covers them, but the clearance had no cleaned records: still closed.
    const plain = passedChecks(covering, true);
    expect(customsCaseStatus({ ...covering, checks: plain }, 'RETURN', { wetCleaned: true }).open).toBe(false);
    const withVinyl = { ...plain, CUSTOMS_RETURN: evaluateCheck(covering, 'CUSTOMS_RETURN', cleared({ wetCleaned: true }), opts(true)) };
    expect(customsCaseStatus({ ...covering, checks: withVinyl }, 'RETURN', { wetCleaned: true }).open).toBe(true);
  });

  it('refuses checks that do not reconcile the invoice and customs', () => {
    const r = route();
    const de = route({ market: 'DE', customs: deCustoms });
    expect(evaluateCheck(r, 'INVOICE', invoice(), opts())).toMatchObject({ passed: true, carrierCents: 1050, adjustmentCents: 0 });
    // A surcharge beyond the quote, all carrier lines counted.
    expect(evaluateCheck(r, 'INVOICE', invoice({ lines: [{ kind: 'TRANSPORT', amountCents: 1050 }, { kind: 'SURCHARGE', amountCents: 140 }] }), opts())).toMatchObject({ passed: false, adjustmentCents: 140 });
    expect(evaluateCheck(r, 'INVOICE', invoice({ currency: 'EUR' }), opts()).passed).toBe(false);
    expect(() => evaluateCheck(r, 'INVOICE', invoice({ lines: [{ kind: 'FUEL', amountCents: 70 }] }), opts())).toThrow('no transport charge');
    // Cross-border: customs lines apart from transport, and each stated - a missing one is not zero.
    const missing = evaluateCheck(de, 'INVOICE', invoice({ lines: [{ kind: 'TRANSPORT', amountCents: 1050 }, { kind: 'IMPORT_TAX', amountCents: 1620 }] }), opts(true));
    expect(missing).toMatchObject({ passed: false, carrierCents: 1050, missingCustoms: ['DUTY', 'BROKERAGE'], customsCharges: { DUTY: null, IMPORT_TAX: [{ issuer: 'CARRIER', ref: 'INV-1', currency: 'CHF', amountCents: 1620 }], BROKERAGE: null } });
    expect(missing.reasons).toEqual([expect.stringContaining('a missing charge is not zero')]);
    const stated = evaluateCheck(de, 'INVOICE', invoice({ lines: [{ kind: 'TRANSPORT', amountCents: 1050 }, { kind: 'DUTY', amountCents: 0 }, { kind: 'IMPORT_TAX', amountCents: 1620 }, { kind: 'BROKERAGE', amountCents: 1500 }] }), opts(true));
    expect(stated).toMatchObject({ passed: true, carrierCents: 1050, missingCustoms: [] });
    // Carrier and broker billing separately: reconciled together.
    const carrierDoc = { issuer: 'CARRIER', ref: 'UPS-77', currency: 'CHF', lines: [{ kind: 'TRANSPORT', amountCents: 980 }, { kind: 'FUEL', amountCents: 70 }] };
    const brokerDoc = { issuer: 'BROKER', ref: 'BRK-12', currency: 'CHF', lines: [{ kind: 'DUTY', amountCents: 0 }, { kind: 'IMPORT_TAX', amountCents: 1620 }, { kind: 'BROKERAGE', amountCents: 1500 }] };
    const together = evaluateCheck(de, 'INVOICE', live({ quotedCents: 1050, documents: [carrierDoc, brokerDoc] }), opts(true));
    expect(together).toMatchObject({ passed: true, invoiceRef: 'UPS-77', carrierCents: 1050, customsCharges: { BROKERAGE: [{ issuer: 'BROKER', ref: 'BRK-12', currency: 'CHF', amountCents: 1500 }] } });
    // Only the carrier's invoice: the broker's charges are missing, not zero.
    expect(evaluateCheck(de, 'INVOICE', live({ quotedCents: 1050, documents: [carrierDoc] }), opts(true))).toMatchObject({ passed: false, missingCustoms: ['DUTY', 'IMPORT_TAX', 'BROKERAGE'] });
    // The same charge billed by both: flagged.
    const twice = evaluateCheck(de, 'INVOICE', live({ quotedCents: 1050, documents: [{ ...carrierDoc, lines: [...carrierDoc.lines, { kind: 'BROKERAGE', amountCents: 1500 }] }, brokerDoc] }), opts(true));
    expect(twice.passed).toBe(false);
    expect(twice.reasons).toEqual([expect.stringContaining('BROKERAGE is billed by both the carrier and the broker')]);
    // A broker does not bill transport; and the carrier's invoice is required.
    expect(() => evaluateCheck(de, 'INVOICE', live({ quotedCents: 1050, documents: [carrierDoc, { ...brokerDoc, lines: [{ kind: 'TRANSPORT', amountCents: 10 }] }] }), opts(true))).toThrow('not a broker charge');
    expect(() => evaluateCheck(de, 'INVOICE', live({ quotedCents: 1050, documents: [brokerDoc] }), opts(true))).toThrow('Add the carrier invoice');
    // Customs clearance: same procedure and payer, every charge stated, within the estimate, conditions evidenced.
    expect(evaluateCheck(de, 'CUSTOMS_RETURN', cleared(), opts(true)).passed).toBe(true);
    expect(evaluateCheck(de, 'CUSTOMS_RETURN', cleared({ procedure: definitive.procedure }), opts(true)).passed).toBe(false);
    expect(evaluateCheck(de, 'CUSTOMS_RETURN', cleared({ brokerageCents: null }), opts(true)).reasons).toEqual([expect.stringContaining('Not stated: brokerage')]);
    expect(evaluateCheck(de, 'CUSTOMS_RETURN', cleared({ taxCents: 900 }), opts(true)).reasons).toEqual([expect.stringContaining('exceed the estimate')]);
    expect(evaluateCheck(de, 'CUSTOMS_RETURN', cleared({ conditionsMet: false }), opts(true)).reasons).toEqual([expect.stringContaining('Inward processing are not shown to be met')]);
    expect(() => evaluateCheck(de, 'CUSTOMS_RETURN', cleared({ entryRef: '' }), opts(true))).toThrow('entry number');
    expect(() => evaluateCheck(r, 'CUSTOMS_RETURN', cleared(), opts(false))).toThrow('does not cross a border');
  });

  it('does not assume duty-free re-entry of originals into the US', () => {
    // CH -> US: no duty and no tax only with the exemption named and its conditions.
    expect(() => validateCustoms({ RETURN: { procedure: 'US entry, DAP', payer: 'CUSTOMER_ON_DELIVERY', dutyPercent: 0, taxPercent: 0, brokerageCents: 2500, currency: 'USD' } })).toThrow('duty-free treatment is not assumed');
    const reentry = {
      procedure: 'US entry claiming HTSUS 9801.00.10',
      payer: 'CUSTOMER_ON_DELIVERY',
      dutyPercent: 0,
      taxPercent: 0,
      brokerageCents: 2500,
      currency: 'USD',
      exemption: 'HTSUS 9801.00.10',
      conditions: 'Returned within 3 years of export, not advanced in value or improved in condition abroad, 19 CFR 10.1 declarations',
    };
    const us = route({ id: 'route-us-ret', market: 'US', direction: 'RETURN', dropOff: null, customs: validateCustoms({ RETURN: reentry }) });
    const evidence = { entryRef: 'US-ENTRY-1', procedure: reentry.procedure, payer: 'CUSTOMER_ON_DELIVERY', currency: 'USD', declaredValueCents: 20000, dutyCents: 0, taxCents: 0, brokerageCents: 2500 };
    expect(evaluateCheck(us, 'CUSTOMS_RETURN', live({ ...evidence, evidence: 'CBP entry summary', conditionsMet: false }), opts(true)).passed).toBe(false);
    expect(evaluateCheck(us, 'CUSTOMS_RETURN', live({ ...evidence, evidence: 'CBP entry summary, export record, 10.1 declarations accepted', conditionsMet: true }), opts(true)).passed).toBe(true);
    // Duty actually assessed (claim refused) is above the estimate: the route cannot open on it.
    expect(evaluateCheck(us, 'CUSTOMS_RETURN', live({ ...evidence, dutyCents: 640, evidence: 'Claim refused', conditionsMet: true }), opts(true)).passed).toBe(false);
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
  it('estimates duty, tax and brokerage per customs case, apart from transport', () => {
    const r = { customs: deCustoms };
    const toEur = (cents: number, from: string) => (from === 'CHF' ? Math.round(cents * 1.05) : cents);
    expect(customsCaseFor('RETURN')).toBe('RETURN');
    expect(customsCaseFor('DONATE')).toBe('NO_RETURN');
    // Kept: 8.1% of EUR 200 = 16.20, plus CHF 15 brokerage = EUR 15.75
    expect(importChargesEstimate(r, 'NO_RETURN', 20000, toEur)).toMatchObject({ dutyCents: 0, taxCents: 1620, brokerageCents: 1575, amountCents: 3195, payer: 'CUSTOMER_AT_CHECKOUT', charged: true });
    // Returned: temporary importation, far less tax.
    expect(importChargesEstimate(r, 'RETURN', 20000, toEur)).toMatchObject({ taxCents: 100, brokerageCents: 1575, amountCents: 1675 });
    // No treatment: unknown, not zero.
    expect(importChargesEstimate({ customs: {} }, 'RETURN', 20000, toEur)).toBeNull();
    const onDelivery = validateCustoms({ RETURN: { ...temporary, payer: 'CUSTOMER_ON_DELIVERY' } });
    expect(importChargesEstimate({ customs: onDelivery }, 'RETURN', 20000, toEur)?.charged).toBe(false);
  });

  it('links the customer to drop-off points near them, https only', () => {
    expect(dropOffLink(route(), { postalCode: '8001', country: 'CH' })).toEqual({ eligible: true, carrierName: 'Swiss Post', url: 'https://places.post.ch/?q=8001', locations: [] });
    expect(dropOffLink(route({ dropOff: null }), { postalCode: '8001', country: 'CH' }).eligible).toBe(false);
    expect(dropOffLink(route({ dropOff: { url: 'http://insecure.example/{postalCode}' } }), { postalCode: '8001', country: 'CH' }).eligible).toBe(false);
  });

  it('changes the quote identity with any input that changes the price or the customs case', () => {
    const base = { routeId: 'r', carrierAccountIds: ['a', 'b'], service: 'SwissPost:PostPacPriority', from: { zip: '8001' }, to: { zip: '3000' }, parcel: { weightKg: 3 }, declaredValueCents: 10000, currency: 'CHF', customsCase: 'RETURN' as const };
    const hash = routeQuoteHash(base);
    expect(routeQuoteHash({ ...base, carrierAccountIds: ['b', 'a'] })).toBe(hash);
    for (const change of [{ parcel: { weightKg: 9 } }, { declaredValueCents: 20000 }, { from: { zip: '8002' } }, { service: 'SwissPost:PostPacEconomy' }, { carrierAccountIds: ['a'] }, { currency: 'EUR' }, { customsCase: 'NO_RETURN' as const }]) {
      expect(routeQuoteHash({ ...base, ...change })).not.toBe(hash);
    }
  });

  it('validates the admin input of a route, customs charges stated explicitly', () => {
    const clean = validateRouteInput({ carrierAccountIds: [' ca_1 ', ''], carrier: 'UPS', service: 'Standard', rateCurrency: 'chf', providerOptions: '{"incoterm":"DAP"}', customs: JSON.stringify({ NO_RETURN: definitive }), dropOff: { carrierName: 'UPS', url: 'https://www.ups.com/dropoff?loc={postalCode}' } });
    expect(clean).toMatchObject({ carrierAccountIds: ['ca_1'], rateCurrency: 'CHF', providerOptions: { incoterm: 'DAP' }, customs: { NO_RETURN: { taxPercent: 8.1, exemption: null, wetCleaned: false } } });
    expect(() => validateRouteInput({ provider: 'DHL' })).toThrow('Unknown provider');
    expect(() => validateRouteInput({ customs: { RETURN: { ...definitive, payer: 'NOBODY' } } })).toThrow('who pays');
    expect(() => validateRouteInput({ customs: { RETURN: { ...definitive, dutyPercent: undefined } } })).toThrow('a missing charge is not zero');
    expect(() => validateRouteInput({ customs: { RETURN: { ...definitive, brokerageCents: '' } } })).toThrow('a missing charge is not zero');
    expect(() => validateRouteInput({ customs: { MAYBE: definitive } })).toThrow('Unknown customs case');
    expect(() => validateRouteInput({ dropOff: { url: 'http://x' } })).toThrow('https');
    expect(() => validateRouteInput({ providerOptions: '{bad' })).toThrow('valid JSON');
  });
});
