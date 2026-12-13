import { createHash } from 'node:crypto';

// Shipping routes of the digitisation service (docs/plans/digitisation-
// service.md, "Drop-off shipping"). There is no pickup: the customer prints a
// prepaid label and hands the box in at an eligible carrier location.
//
// One DigitisationRoute per market (customer country) and direction:
//   INBOUND  customer -> lab, quoted before checkout, bought once after payment;
//   RETURN   lab -> customer, only when the originals are returned.
// A route names the provider (EasyPost, filtered to the route's carrier
// accounts), the one carrier service, the currency the account bills in,
// the customs treatment of cross-border parcels (separately for originals
// that come back and for originals that stay) and where the parcel is handed
// in. It stays OFF until its live checks are recorded:
//   RATE     the account returned a real price in the expected currency,
//            matching the carrier portal;
//   LABEL    it produced a usable, printable label;
//   DROPOFF  (inbound) a drop-off point accepted that label (first scan);
//   INVOICE  the final documents reconciled together - the carrier's
//            invoice and, where customs is billed separately, the broker's:
//            every carrier charge against the quote, customs duty, import
//            tax and brokerage listed separately (a charge no document
//            states is not zero; one billed by both is flagged).
//   CUSTOMS_RETURN / CUSTOMS_NO_RETURN  (cross-border) a real clearance
//            under the configured treatment of that case, with its charges
//            within the estimate and the conditions of any exemption
//            evidenced. A return route needs its RETURN case. On an inbound
//            route each case opens its own option: until CUSTOMS_RETURN is
//            confirmed nobody can ask for the originals back, until
//            CUSTOMS_NO_RETURN nobody can donate or recycle them. Whether a
//            returned original qualifies for temporary importation (or for
//            duty-free re-entry) is never assumed - and wet-cleaned records
//            need a treatment and a clearance confirmed for them.
// Pure and unit-tested; lib/digitisationDropOff.ts does the provider calls.

export const ROUTE_DIRECTIONS = ['INBOUND', 'RETURN'] as const;
export type RouteDirection = (typeof ROUTE_DIRECTIONS)[number];
export const ROUTE_PROVIDERS = ['EASYPOST', 'UPS'] as const;
// Providers with a working adapter. UPS direct is only to be built where
// EasyPost cannot rate and buy the exact Swiss-billed import service.
export const IMPLEMENTED_PROVIDERS = ['EASYPOST'];
export const CHECKS = ['RATE', 'LABEL', 'DROPOFF', 'INVOICE', 'CUSTOMS_RETURN', 'CUSTOMS_NO_RETURN'] as const;
export type CheckName = (typeof CHECKS)[number];
export const IMPORT_CHARGE_PAYERS = ['CUSTOMER_AT_CHECKOUT', 'CUSTOMER_ON_DELIVERY', 'LAB'] as const;
export type ImportChargesPayer = (typeof IMPORT_CHARGE_PAYERS)[number];

// Customs cases: the originals come back (inbound and return leg), or they
// stay with the lab (donated or recycled; inbound only). Each has its own
// procedure and charges - temporary importation is not a definitive import.
export const CUSTOMS_CASES = ['RETURN', 'NO_RETURN'] as const;
export type CustomsCase = (typeof CUSTOMS_CASES)[number];
export const CUSTOMS_CASE_LABELS: Record<CustomsCase, string> = { RETURN: 'originals returned', NO_RETURN: 'no return' };

// Invoice lines: carrier charges (reconciled against the quote) and customs
// charges (listed separately, never part of the transport price).
export const CARRIER_CHARGES = ['TRANSPORT', 'FUEL', 'SURCHARGE', 'OTHER'] as const;
export const CUSTOMS_CHARGES = ['DUTY', 'IMPORT_TAX', 'BROKERAGE'] as const;

export type DropOffConfig = { finder?: 'LINK'; carrierName?: string; url?: string };
// Duty, tax and brokerage are always stated: a rate response that names no
// import charge does not make it zero. A treatment without duty and tax
// must name the exemption it relies on and its conditions (e.g. HTSUS
// 9801.00.10 for originals re-entering the US: within 3 years, not
// advanced in value or improved in condition abroad, 19 CFR 10.1 papers).
export type CustomsTreatment = {
  procedure: string;
  payer: ImportChargesPayer;
  dutyPercent: number;
  taxPercent: number;
  brokerageCents: number;
  currency: string;
  exemption: string | null;
  conditions: string | null;
  // Confirmed to apply to wet-cleaned records too (cleaning may count as
  // processing or as "improved in condition", e.g. for HTSUS 9801.00.10).
  wetCleaned: boolean;
};

// Media the lab wet-cleans before transfer (lib/digitisationPricing.ts).
export const WET_CLEANED_SKUS = ['VINYL_LP', 'VINYL_SINGLE'];
// New goods made by the lab (USB stick, CD copies). Sent across a border
// they are an export of new goods - their customs treatment and charges
// are not confirmed, so new pilot orders stay digital-only across borders.
export const PHYSICAL_COPY_SKUS = ['USB_STICK', 'CD_COPY'] as const;

export function hasPhysicalCopies(lines: Array<{ sku: string; quantity?: number }>): boolean {
  return lines.some((line) => (PHYSICAL_COPY_SKUS as readonly string[]).includes(line.sku) && (line.quantity ?? 1) > 0);
}

export function hasWetCleaned(lines: Array<{ sku: string; quantity?: number }>): boolean {
  return lines.some((line) => WET_CLEANED_SKUS.includes(line.sku) && (line.quantity ?? 1) > 0);
}
export type RouteCheck = { at: string; by: string | null; mode: 'LIVE' | 'TEST'; passed: boolean; [key: string]: unknown };

export type Route = {
  id: string;
  market: string;
  direction: string;
  labCode: string;
  enabled: boolean;
  provider: string;
  carrierAccountIds: string[];
  carrier: string | null;
  service: string | null;
  rateCurrency: string | null;
  providerOptions: unknown;
  customs: unknown;
  dropOff: unknown;
  checks: unknown;
};

export type LabInfo = { code: string; country: string; enabled: boolean; street1?: string | null; postalCode?: string | null; city?: string | null; phone?: string | null; email?: string | null };

export class RouteInputError extends Error {}

export function routeChecks(route: Pick<Route, 'checks'>): Partial<Record<CheckName, RouteCheck>> {
  return route.checks && typeof route.checks === 'object' ? (route.checks as any) : {};
}

// The countries a parcel of this route travels between.
export function routeCountries(route: Pick<Route, 'market' | 'direction'>, lab: Pick<LabInfo, 'country'>) {
  return route.direction === 'INBOUND' ? { from: route.market, to: lab.country } : { from: lab.country, to: route.market };
}

export function isCrossBorder(route: Pick<Route, 'market' | 'direction'>, lab: Pick<LabInfo, 'country'>): boolean {
  const { from, to } = routeCountries(route, lab);
  return from !== to;
}

// The customs cases a route carries: an inbound parcel may or may not come
// back; a return parcel always is the returned originals.
export function customsCases(route: Pick<Route, 'direction'>): CustomsCase[] {
  return route.direction === 'INBOUND' ? ['RETURN', 'NO_RETURN'] : ['RETURN'];
}

export function customsCaseFor(originalsChoice: string | null | undefined): CustomsCase {
  return originalsChoice === 'RETURN' ? 'RETURN' : 'NO_RETURN';
}

export function treatmentFor(route: Pick<Route, 'customs'>, customsCase: CustomsCase): CustomsTreatment | null {
  const all = route.customs && typeof route.customs === 'object' ? (route.customs as Record<string, CustomsTreatment>) : {};
  return all[customsCase] ?? null;
}

// The checks an enabled route needs: price, label, final invoice and - for
// the customer's parcel - a drop-off point that took it (the lab hands in
// returns itself). A cross-border return route also needs its clearance;
// an inbound one opens each customs case separately (customsCaseStatus).
export function requiredChecks(route: Pick<Route, 'direction'>, crossBorder: boolean): CheckName[] {
  const base: CheckName[] = route.direction === 'INBOUND' ? ['RATE', 'LABEL', 'DROPOFF', 'INVOICE'] : ['RATE', 'LABEL', 'INVOICE'];
  return crossBorder && route.direction === 'RETURN' ? [...base, 'CUSTOMS_RETURN'] : base;
}

// Every check shown for a route: the required ones and the customs cases.
export function routeCheckNames(route: Pick<Route, 'direction'>, crossBorder: boolean): CheckName[] {
  const names = new Set<CheckName>(requiredChecks(route, crossBorder));
  if (crossBorder) for (const c of customsCases(route)) names.add(`CUSTOMS_${c}` as CheckName);
  return CHECKS.filter((name) => names.has(name));
}

// Whether a customs case is open for an order: its treatment is set, its
// clearance was confirmed live (admins trying a route on the EasyPost
// TEST key may skip the clearance), and - for originals that come back -
// wet-cleaned records are covered by both the treatment and the clearance.
export function customsCaseStatus(
  route: Pick<Route, 'customs' | 'checks'>,
  customsCase: CustomsCase,
  options: { wetCleaned: boolean; trial?: boolean },
): { open: boolean; reason: 'NOT_SET' | 'NOT_CONFIRMED' | 'WET_CLEANED' | null } {
  const treatment = treatmentFor(route, customsCase);
  if (!treatment) return { open: false, reason: 'NOT_SET' };
  const check = routeChecks(route)[`CUSTOMS_${customsCase}` as CheckName];
  const confirmed = Boolean(check && check.mode === 'LIVE' && check.passed);
  if (!confirmed && !options.trial) return { open: false, reason: 'NOT_CONFIRMED' };
  if (customsCase === 'RETURN' && options.wetCleaned && !(treatment.wetCleaned && (options.trial || check?.wetCleaned === true))) return { open: false, reason: 'WET_CLEANED' };
  return { open: true, reason: null };
}

// Why this route cannot be switched on (empty = it can).
export function routeBlockers(route: Route, lab: LabInfo | null): string[] {
  const problems: string[] = [];
  if (!lab) problems.push(`Lab ${route.labCode} does not exist.`);
  else {
    if (!lab.enabled) problems.push(`Lab ${lab.code} is closed.`);
    if (!(lab.street1 && lab.postalCode && lab.city && lab.phone && lab.email)) problems.push(`Lab ${lab.code} has no complete address.`);
  }
  if (!IMPLEMENTED_PROVIDERS.includes(route.provider)) problems.push(`No ${route.provider} adapter exists yet.`);
  if (!route.carrierAccountIds.length) problems.push('No carrier account is set.');
  if (!route.carrier || !route.service) problems.push('No carrier service is set.');
  if (!route.rateCurrency) problems.push('The currency the account bills in is not set.');
  const dropOff = (route.dropOff ?? null) as DropOffConfig | null;
  if (route.direction === 'INBOUND' && !dropOff?.url) problems.push('No drop-off finder is set for customers.');
  const crossBorder = Boolean(lab && isCrossBorder(route, lab));
  if (crossBorder && route.direction === 'RETURN' && !treatmentFor(route, 'RETURN')) {
    problems.push('Cross-border (originals returned): the customs treatment - procedure, payer, duty, tax and brokerage - is not set.');
  }
  if (crossBorder && route.direction === 'INBOUND') {
    const cases = customsCases(route);
    if (!cases.some((c) => treatmentFor(route, c))) problems.push('Cross-border: no customs treatment is set for either case (originals returned, no return).');
    else if (!cases.some((c) => customsCaseStatus(route, c, { wetCleaned: false }).open)) problems.push('Cross-border: no customs case is confirmed yet (CUSTOMS_RETURN or CUSTOMS_NO_RETURN).');
  }
  const checks = routeChecks(route);
  for (const name of requiredChecks(route, crossBorder)) {
    const check = checks[name];
    if (!check) problems.push(`The ${name} check has not been run.`);
    else if (check.mode !== 'LIVE') problems.push(`The ${name} check was only run in test mode.`);
    else if (!check.passed) problems.push(`The ${name} check did not pass.`);
  }
  return problems;
}

// Recording one live check. The outcome is computed here from the evidence,
// not taken from the caller.
export function evaluateCheck(
  route: Pick<Route, 'rateCurrency' | 'customs' | 'direction'>,
  name: CheckName,
  input: any,
  options: { by: string | null; crossBorder: boolean; now?: Date },
): RouteCheck {
  const { by, crossBorder } = options;
  const now = options.now ?? new Date();
  const mode = input?.mode === 'LIVE' ? 'LIVE' : 'TEST';
  const base = { at: now.toISOString(), by, mode } as const;
  const note = input?.note ? String(input.note).slice(0, 500) : null;
  if (name === 'RATE') {
    const amountCents = Math.trunc(Number(input?.amountCents));
    const portalAmountCents = input?.portalAmountCents == null ? null : Math.trunc(Number(input.portalAmountCents));
    const currency = String(input?.currency ?? '').toUpperCase();
    if (!Number.isInteger(amountCents) || amountCents <= 0) throw new RouteInputError('Enter the price the account returned.');
    // Account rate vs carrier portal: equal within 1% (rounding, fuel surcharge updates).
    const matchesPortal = portalAmountCents != null && Math.abs(amountCents - portalAmountCents) <= Math.max(1, Math.round(portalAmountCents / 100));
    const passed = currency === route.rateCurrency && matchesPortal;
    return { ...base, passed, amountCents, currency, expectedCurrency: route.rateCurrency, portalAmountCents, matchesPortal, note };
  }
  if (name === 'LABEL') {
    const trackingCode = String(input?.trackingCode ?? '').trim();
    const printable = input?.printable === true;
    if (!trackingCode) throw new RouteInputError('Enter the tracking number of the test label.');
    return { ...base, passed: printable, trackingCode, printable, note };
  }
  if (name === 'DROPOFF') {
    const trackingCode = String(input?.trackingCode ?? '').trim();
    const location = String(input?.location ?? '').trim().slice(0, 200);
    const accepted = input?.accepted === true;
    const firstScanAt = input?.firstScanAt ? new Date(input.firstScanAt) : null;
    if (!trackingCode || !location) throw new RouteInputError('Enter the tracking number and the drop-off location.');
    // Accepted at the counter is not enough: the carrier must have scanned it.
    const scanned = Boolean(firstScanAt && !Number.isNaN(firstScanAt.getTime()));
    return { ...base, passed: accepted && scanned, trackingCode, location, accepted, firstScanAt: scanned ? firstScanAt!.toISOString() : null, note };
  }
  if (name === 'INVOICE') return evaluateInvoice(route, input, base, note, crossBorder);
  return evaluateCustoms(route, name.slice('CUSTOMS_'.length) as CustomsCase, input, base, note, crossBorder);
}

const cleanText = (value: unknown, max: number) => (value == null || String(value).trim() === '' ? null : String(value).trim().slice(0, max));
const centsOrNull = (value: unknown) => (value == null || value === '' ? null : Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : NaN);

// The final documents of the test label, reconciled together: the
// carrier's invoice and - when customs is billed separately - the
// broker's. Carrier charges together must not exceed the quote (in the
// account's currency); duty, import tax and brokerage are listed apart.
// Across a border each must be stated by some document: a charge no
// document states is not zero. One stated with an amount by both carrier
// and broker is flagged as possibly billed twice.
export const INVOICE_ISSUERS = ['CARRIER', 'BROKER'] as const;
function evaluateInvoice(route: Pick<Route, 'rateCurrency'>, input: any, base: any, note: string | null, crossBorder: boolean): RouteCheck {
  const quotedCents = Math.trunc(Number(input?.quotedCents));
  if (!Number.isInteger(quotedCents) || quotedCents <= 0) throw new RouteInputError('Enter the quoted amount of that label.');
  const raw: any[] = Array.isArray(input?.documents) && input.documents.length ? input.documents : [{ issuer: 'CARRIER', ref: input?.invoiceRef, currency: input?.currency, lines: input?.lines }];
  const documents = raw.map((doc) => {
    const issuer = String(doc?.issuer ?? '').toUpperCase();
    if (!INVOICE_ISSUERS.includes(issuer as any)) throw new RouteInputError(`Unknown document issuer ${issuer || '(none)'}: CARRIER or BROKER.`);
    const ref = cleanText(doc?.ref, 80);
    if (!ref) throw new RouteInputError(issuer === 'CARRIER' ? 'Enter the carrier invoice number.' : 'Enter the broker invoice number.');
    const currency = String(doc?.currency ?? '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new RouteInputError(`Enter the currency of ${ref}.`);
    const allowed: readonly string[] = issuer === 'CARRIER' ? [...CARRIER_CHARGES, ...CUSTOMS_CHARGES] : CUSTOMS_CHARGES;
    const lines = (Array.isArray(doc?.lines) ? doc.lines : []).map((line: any) => {
      const kind = String(line?.kind ?? '').toUpperCase();
      if (!allowed.includes(kind)) throw new RouteInputError(`${ref}: ${kind || '(none)'} is not a ${issuer === 'CARRIER' ? 'carrier' : 'broker'} charge.`);
      const amountCents = centsOrNull(line?.amountCents);
      if (amountCents == null || Number.isNaN(amountCents)) throw new RouteInputError(`${ref}: enter the amount of the ${kind} charge.`);
      return { kind, amountCents, label: cleanText(line?.label, 120) };
    });
    return { issuer, ref, currency, lines };
  });
  const carrierDocs = documents.filter((doc) => doc.issuer === 'CARRIER');
  if (!carrierDocs.length) throw new RouteInputError('Add the carrier invoice.');
  if (!carrierDocs.some((doc) => doc.lines.some((line: any) => line.kind === 'TRANSPORT'))) throw new RouteInputError('The invoice has no transport charge.');
  const reasons: string[] = [];
  for (const doc of carrierDocs) {
    if (doc.currency !== route.rateCurrency) reasons.push(`Invoiced in ${doc.currency} (${doc.ref}), the account bills in ${route.rateCurrency ?? '?'}.`);
  }
  const carrierCents = carrierDocs.flatMap((doc) => doc.lines).filter((line: any) => (CARRIER_CHARGES as readonly string[]).includes(line.kind)).reduce((sum: number, line: any) => sum + line.amountCents, 0);
  if (carrierCents > quotedCents) reasons.push(`Carrier charges ${carrierCents} exceed the quote ${quotedCents}.`);
  // Customs charges per kind, with the document that states them.
  const customsCharges: Record<string, Array<{ issuer: string; ref: string; currency: string; amountCents: number }> | null> = {};
  for (const kind of CUSTOMS_CHARGES) {
    const stated = documents.flatMap((doc) => doc.lines.filter((line: any) => line.kind === kind).map((line: any) => ({ issuer: doc.issuer, ref: doc.ref, currency: doc.currency, amountCents: line.amountCents })));
    customsCharges[kind] = stated.length ? stated : null;
    const billedBy = new Set(stated.filter((entry) => entry.amountCents !== 0).map((entry) => entry.issuer));
    if (billedBy.size > 1) reasons.push(`${kind} is billed by both the carrier and the broker - check for double billing.`);
  }
  const missingCustoms = crossBorder ? CUSTOMS_CHARGES.filter((kind) => customsCharges[kind] == null) : [];
  if (missingCustoms.length) reasons.push(`Not stated by any document: ${missingCustoms.join(', ')} (a missing charge is not zero - enter 0 only if a document says so).`);
  return {
    ...base,
    passed: reasons.length === 0,
    invoiceRef: carrierDocs[0].ref,
    currency: carrierDocs[0].currency,
    quotedCents,
    carrierCents,
    adjustmentCents: carrierCents - quotedCents,
    customsCharges,
    missingCustoms,
    documents,
    reasons,
    note,
  };
}

// A real clearance of a test parcel under the treatment configured for one
// customs case.
function evaluateCustoms(route: Pick<Route, 'customs' | 'direction'>, customsCase: CustomsCase, input: any, base: any, note: string | null, crossBorder: boolean): RouteCheck {
  if (!crossBorder) throw new RouteInputError('This route does not cross a border.');
  if (!customsCases(route).includes(customsCase)) throw new RouteInputError(`A ${route.direction} route has no "${CUSTOMS_CASE_LABELS[customsCase]}" case.`);
  const treatment = treatmentFor(route, customsCase);
  if (!treatment) throw new RouteInputError(`Set the customs treatment for "${CUSTOMS_CASE_LABELS[customsCase]}" first.`);
  const entryRef = cleanText(input?.entryRef, 80);
  const evidence = cleanText(input?.evidence, 2000);
  if (!entryRef) throw new RouteInputError('Enter the customs declaration or entry number of the test parcel.');
  if (!evidence) throw new RouteInputError('Describe the evidence (clearance documents, broker confirmation).');
  const declaredValueCents = Math.trunc(Number(input?.declaredValueCents));
  if (!Number.isInteger(declaredValueCents) || declaredValueCents <= 0) throw new RouteInputError('Enter the declared value of the test parcel.');
  const procedure = cleanText(input?.procedure, 160);
  const payer = cleanText(input?.payer, 40);
  const currency = String(input?.currency ?? '').toUpperCase();
  const charged = { dutyCents: centsOrNull(input?.dutyCents), taxCents: centsOrNull(input?.taxCents), brokerageCents: centsOrNull(input?.brokerageCents) };
  if (Object.values(charged).some((value) => Number.isNaN(value))) throw new RouteInputError('Charges must be amounts in cents.');
  const conditionsMet = input?.conditionsMet === true;
  // The test parcel held wet-cleaned records: only then does this
  // clearance open the case for them.
  const wetCleaned = input?.wetCleaned === true;
  const estimate = treatmentEstimate(treatment, declaredValueCents);
  const reasons: string[] = [];
  if (procedure !== treatment.procedure) reasons.push(`Cleared as "${procedure ?? '?'}", configured "${treatment.procedure}".`);
  if (payer !== treatment.payer) reasons.push(`Charges went to ${payer ?? '?'}, configured ${treatment.payer}.`);
  if (currency !== treatment.currency) reasons.push(`Charges in ${currency || '?'}, the estimate is in ${treatment.currency}.`);
  const missing = Object.entries(charged).filter(([, value]) => value == null).map(([key]) => key.replace('Cents', ''));
  if (missing.length) reasons.push(`Not stated: ${missing.join(', ')} (a missing charge is not zero).`);
  else {
    const actual = (charged.dutyCents ?? 0) + (charged.taxCents ?? 0) + (charged.brokerageCents ?? 0);
    if (actual > estimate.totalCents) reasons.push(`Charges ${actual} exceed the estimate ${estimate.totalCents}: raise the estimate first.`);
  }
  if ((treatment.exemption || treatment.conditions) && !conditionsMet) reasons.push(`The conditions of ${treatment.exemption ?? 'the treatment'} are not shown to be met.`);
  return { ...base, passed: reasons.length === 0, customsCase, entryRef, procedure, payer, currency, declaredValueCents, ...charged, estimate, exemption: treatment.exemption, conditionsMet, wetCleaned, evidence, reasons, note };
}

// ── Import charges ──────────────────────────────────────────────────────────
// Duty, import tax and brokerage of a cross-border parcel, kept apart from
// the transport price and from each other. Estimated from the treatment of
// the parcel's customs case (rates confirmed for that procedure) on the
// declared value; never taken as zero because a rate response omits them.
export function treatmentEstimate(treatment: CustomsTreatment, declaredValueCents: number) {
  const dutyCents = Math.round((declaredValueCents * treatment.dutyPercent) / 100);
  const taxCents = Math.round((declaredValueCents * treatment.taxPercent) / 100);
  return { dutyCents, taxCents, brokerageCents: treatment.brokerageCents, totalCents: dutyCents + taxCents + treatment.brokerageCents };
}

// In the order currency: value-based charges on the declared value (in that
// currency), brokerage converted from the treatment's currency. Null when
// the case has no treatment - the caller must treat that as "unknown".
export function importChargesEstimate(route: Pick<Route, 'customs'>, customsCase: CustomsCase, declaredValueCents: number, convert: (cents: number, from: string) => number) {
  const treatment = treatmentFor(route, customsCase);
  if (!treatment) return null;
  const { dutyCents, taxCents } = treatmentEstimate(treatment, declaredValueCents);
  const brokerageCents = treatment.brokerageCents ? convert(treatment.brokerageCents, treatment.currency) : 0;
  return {
    customsCase,
    procedure: treatment.procedure,
    dutyCents,
    taxCents,
    brokerageCents,
    amountCents: dutyCents + taxCents + brokerageCents,
    payer: treatment.payer,
    charged: treatment.payer === 'CUSTOMER_AT_CHECKOUT',
  };
}

// ── Drop-off ────────────────────────────────────────────────────────────────
export type DropOffInfo = { eligible: boolean; carrierName: string | null; url: string | null; locations: Array<{ name: string; address: string; url?: string | null }> };

export function dropOffLink(route: Pick<Route, 'dropOff'>, address: { postalCode: string; country: string; city?: string | null }): DropOffInfo {
  const config = (route.dropOff ?? null) as DropOffConfig | null;
  if (!config?.url) return { eligible: false, carrierName: config?.carrierName ?? null, url: null, locations: [] };
  const url = config.url
    .replace('{postalCode}', encodeURIComponent(address.postalCode))
    .replace('{country}', encodeURIComponent(address.country))
    .replace('{city}', encodeURIComponent(address.city ?? ''));
  return { eligible: /^https:\/\//.test(url), carrierName: config.carrierName ?? null, url, locations: [] };
}

// ── Quote identity ──────────────────────────────────────────────────────────
// Everything that changes the price: route, account, service, addresses,
// packed parcel, declared value and checkout currency. A different hash
// means the quote must be made again.
export function routeQuoteHash(parts: {
  routeId: string;
  carrierAccountIds: string[];
  service: string | null;
  from: unknown;
  to: unknown;
  parcel: unknown;
  declaredValueCents: number;
  currency: string;
  customsCase?: CustomsCase | null;
}): string {
  return createHash('sha256').update(JSON.stringify({ ...parts, carrierAccountIds: [...parts.carrierAccountIds].sort() })).digest('hex').slice(0, 32);
}

// The configurable fields of a route, validated.
export function validateRouteInput(input: any) {
  const text = (value: unknown, max: number) => (value == null || String(value).trim() === '' ? null : String(value).trim().slice(0, max));
  const provider = String(input?.provider ?? 'EASYPOST');
  if (!ROUTE_PROVIDERS.includes(provider as any)) throw new RouteInputError('Unknown provider.');
  const accounts = (Array.isArray(input?.carrierAccountIds) ? input.carrierAccountIds : []).map((id: unknown) => String(id).trim()).filter(Boolean);
  if (accounts.length > 5) throw new RouteInputError('At most 5 carrier accounts.');
  const dropOff = input?.dropOff ? { finder: 'LINK' as const, carrierName: text(input.dropOff.carrierName, 80), url: text(input.dropOff.url, 500) } : null;
  if (dropOff?.url && !/^https:\/\//.test(dropOff.url)) throw new RouteInputError('The drop-off finder link must start with https://');
  const parseJson = (value: unknown, name: string) => {
    if (value == null || value === '') return null;
    if (typeof value === 'object') return value;
    try {
      return JSON.parse(String(value));
    } catch {
      throw new RouteInputError(`${name} is not valid JSON.`);
    }
  };
  return {
    labCode: text(input?.labCode, 10) ?? undefined,
    provider,
    carrierAccountIds: accounts,
    carrier: text(input?.carrier, 60),
    service: text(input?.service, 80),
    rateCurrency: text(input?.rateCurrency, 3)?.toUpperCase() ?? null,
    providerOptions: parseJson(input?.providerOptions, 'Provider options') ?? {},
    customs: validateCustoms(parseJson(input?.customs, 'Customs')),
    dropOff,
    notes: text(input?.notes, 2000),
  };
}

// { RETURN?: treatment, NO_RETURN?: treatment }, each complete: procedure,
// payer, duty %, tax %, brokerage and its currency all stated explicitly.
export function validateCustoms(raw: unknown): Partial<Record<CustomsCase, CustomsTreatment>> {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RouteInputError('Customs must be an object keyed RETURN / NO_RETURN.');
  const result: Partial<Record<CustomsCase, CustomsTreatment>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, any>)) {
    if (!CUSTOMS_CASES.includes(key as CustomsCase)) throw new RouteInputError(`Unknown customs case ${key}.`);
    if (value == null) continue;
    const label = CUSTOMS_CASE_LABELS[key as CustomsCase];
    const procedure = cleanText(value.procedure, 160);
    if (!procedure) throw new RouteInputError(`Customs (${label}): enter the confirmed procedure.`);
    const payer = String(value.payer ?? '');
    if (!IMPORT_CHARGE_PAYERS.includes(payer as any)) throw new RouteInputError(`Customs (${label}): who pays import charges (${IMPORT_CHARGE_PAYERS.join(', ')})?`);
    const number = (name: string, what: string) => {
      const v = value[name];
      if (v == null || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0) throw new RouteInputError(`Customs (${label}): enter ${what} - a missing charge is not zero.`);
      return Number(v);
    };
    const dutyPercent = number('dutyPercent', 'the duty rate in %');
    const taxPercent = number('taxPercent', 'the import tax rate in %');
    const brokerageCents = Math.trunc(number('brokerageCents', 'the brokerage fee in cents'));
    const currency = String(value.currency ?? '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new RouteInputError(`Customs (${label}): enter the currency of the brokerage fee.`);
    const exemption = cleanText(value.exemption, 160);
    const conditions = cleanText(value.conditions, 1000);
    if (dutyPercent === 0 && taxPercent === 0 && !(exemption && conditions)) {
      throw new RouteInputError(`Customs (${label}): no duty and no tax needs the exemption it relies on and its conditions - duty-free treatment is not assumed.`);
    }
    result[key as CustomsCase] = { procedure, payer: payer as ImportChargesPayer, dutyPercent, taxPercent, brokerageCents, currency, exemption, conditions, wetCleaned: value.wetCleaned === true };
  }
  return result;
}
