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
// the customs set-up for cross-border parcels and where the parcel is handed
// in. It stays OFF until its live checks are recorded:
//   RATE     the account returned a real price in the expected currency,
//            matching the carrier portal;
//   LABEL    it produced a usable, printable label;
//   DROPOFF  a drop-off point accepted that label (first carrier scan);
//   INVOICE  (reported, not required to enable) the carrier's final invoice
//            matched the quote.
// Pure and unit-tested; lib/digitisationDropOff.ts does the provider calls.

export const ROUTE_DIRECTIONS = ['INBOUND', 'RETURN'] as const;
export type RouteDirection = (typeof ROUTE_DIRECTIONS)[number];
export const ROUTE_PROVIDERS = ['EASYPOST', 'UPS'] as const;
// Providers with a working adapter. UPS direct is only to be built where
// EasyPost cannot rate and buy the exact Swiss-billed import service.
export const IMPLEMENTED_PROVIDERS = ['EASYPOST'];
export const CHECKS = ['RATE', 'LABEL', 'DROPOFF', 'INVOICE'] as const;
export type CheckName = (typeof CHECKS)[number];
export const IMPORT_CHARGE_PAYERS = ['CUSTOMER_AT_CHECKOUT', 'CUSTOMER_ON_DELIVERY', 'LAB'] as const;

export type DropOffConfig = { finder?: 'LINK'; carrierName?: string; url?: string };
export type ImportChargesConfig = { taxPercent?: number; dutyPercent?: number; brokerageCents?: number; currency?: string };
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
  customsProcedure: string | null;
  importChargesPayer: string | null;
  importCharges: unknown;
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

// The checks an enabled route needs: price, label and - for the customer's
// parcel - a drop-off point that took it. The lab hands in returns itself.
export function requiredChecks(route: Pick<Route, 'direction'>): CheckName[] {
  return route.direction === 'INBOUND' ? ['RATE', 'LABEL', 'DROPOFF'] : ['RATE', 'LABEL'];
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
  if (lab && isCrossBorder(route, lab)) {
    if (!route.customsProcedure) problems.push('Cross-border: the customs procedure is not confirmed.');
    if (!route.importChargesPayer || !IMPORT_CHARGE_PAYERS.includes(route.importChargesPayer as any)) problems.push('Cross-border: who pays import charges is not confirmed.');
    if (route.importChargesPayer && route.importChargesPayer !== 'LAB' && !route.importCharges) problems.push('Cross-border: no import charges estimate is set.');
  }
  const checks = routeChecks(route);
  for (const name of requiredChecks(route)) {
    const check = checks[name];
    if (!check) problems.push(`The ${name} check has not been run.`);
    else if (check.mode !== 'LIVE') problems.push(`The ${name} check was only run in test mode.`);
    else if (!check.passed) problems.push(`The ${name} check did not pass.`);
  }
  return problems;
}

// Recording one live check. The outcome is computed here from the evidence,
// not taken from the caller.
export function evaluateCheck(route: Pick<Route, 'rateCurrency'>, name: CheckName, input: any, by: string | null, now = new Date()): RouteCheck {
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
  const invoicedCents = Math.trunc(Number(input?.invoicedCents));
  const quotedCents = Math.trunc(Number(input?.quotedCents));
  const currency = String(input?.currency ?? '').toUpperCase();
  if (!Number.isInteger(invoicedCents) || !Number.isInteger(quotedCents)) throw new RouteInputError('Enter the quoted and invoiced amounts.');
  return { ...base, passed: invoicedCents <= quotedCents && currency === route.rateCurrency, invoicedCents, quotedCents, currency, adjustmentCents: invoicedCents - quotedCents, note };
}

// ── Import charges ──────────────────────────────────────────────────────────
// Duties, taxes and brokerage of a cross-border parcel, kept apart from the
// transport price. An estimate from the route's settings (rates confirmed
// for the customs procedure) on the declared value.
export function importChargesEstimate(route: Pick<Route, 'importCharges' | 'importChargesPayer'>, declaredValueCents: number, convert: (cents: number, from: string) => number) {
  const config = (route.importCharges ?? null) as ImportChargesConfig | null;
  if (!config || !route.importChargesPayer || route.importChargesPayer === 'LAB') return null;
  const currency = String(config.currency ?? '').toUpperCase();
  const percent = Math.max(0, Number(config.taxPercent ?? 0)) + Math.max(0, Number(config.dutyPercent ?? 0));
  const brokerage = Math.max(0, Math.trunc(Number(config.brokerageCents ?? 0)));
  // Charges on the declared value, in the order currency, plus the
  // brokerage fee converted from the carrier's currency.
  const onValue = Math.round((declaredValueCents * percent) / 100);
  const amountCents = onValue + (brokerage ? convert(brokerage, currency || 'CHF') : 0);
  return { amountCents, payer: route.importChargesPayer, charged: route.importChargesPayer === 'CUSTOMER_AT_CHECKOUT' };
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
}): string {
  return createHash('sha256').update(JSON.stringify({ ...parts, carrierAccountIds: [...parts.carrierAccountIds].sort() })).digest('hex').slice(0, 32);
}

// The configurable fields of a route, validated.
export function validateRouteInput(input: any) {
  const text = (value: unknown, max: number) => (value == null || String(value).trim() === '' ? null : String(value).trim().slice(0, max));
  const provider = String(input?.provider ?? 'EASYPOST');
  if (!ROUTE_PROVIDERS.includes(provider as any)) throw new RouteInputError('Unknown provider.');
  const payer = text(input?.importChargesPayer, 40);
  if (payer && !IMPORT_CHARGE_PAYERS.includes(payer as any)) throw new RouteInputError('Unknown import charges payer.');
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
    customsProcedure: text(input?.customsProcedure, 120),
    importChargesPayer: payer,
    importCharges: parseJson(input?.importCharges, 'Import charges'),
    dropOff,
    notes: text(input?.notes, 2000),
  };
}
