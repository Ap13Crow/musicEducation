import type { PrismaClient } from '@my-music-coach/database';
import { EasyPostError, type EasyPostClient, type EpRate, type EpShipment } from './shipping/easypost.js';
import { convertCents, fxTable } from './fxRates.js';
import {
  MAX_SHIPPING_ATTEMPTS,
  RATE_QUOTE_MINUTES,
  ShippingInputError,
  customsFor,
  insuranceUsd,
  labEpAddress,
  maxItemsPerParcel,
  nextRetryAt,
  parcelFor,
  rateCents,
  rateLabel,
  toEpAddress,
} from './digitisationShipping.js';
import type { ParcelPreset } from './digitisationLabs.js';
import type { PostalAddress } from './digitisationOrders.js';
import { RETURN_READY_STATUSES, easypostFor, openSystemTicket, queueCustomerMail, type MediaLine } from './digitisationShippingService.js';
import { dropOffLink, routeCountries, routeQuoteHash, treatmentFor, type CustomsCase, type DropOffInfo, type Route, type RouteDirection } from './digitisationRoutes.js';
import { getFrontendUrl } from '../resolvers/payments.js';
import { logger } from '../utils/logger.js';

// Drop-off shipping of the digitisation service (docs/plans/digitisation-
// service.md, "Drop-off shipping"). No pickup: every new order ships with a
// prepaid label the customer prints, sticks on the box and hands in at an
// eligible carrier location.
//
//  - quoteRoute: before checkout, the exact transport of the order on its
//    route (packed parcel, real addresses, declared value, the route's
//    carrier account and service). Saved as a DigitisationRateQuote with the
//    provider, account, service, EasyPost shipment/rate id, the carrier's
//    amount and currency, the checkout amount and currency and the expiry.
//  - issueInboundLabel / runDropOffLabels: after verified payment, buy that
//    quoted label once. The purchase request is written down first; after a
//    timeout the next attempt looks the EasyPost shipment up before buying.
//    If the same carrier/account/service is gone, the currency differs or
//    the price went up, the order is held (ON_HOLD + ticket): no other
//    carrier is substituted and the customer is never charged more.
//  - issueReturnLabel: lab -> customer, separately, only when the customer
//    asked for the originals back, on the same terms.
// Courier pickups (lib/digitisationShippingService.ts bookInbound) remain
// only for orders placed before drop-off shipping.

type Db = PrismaClient | any;

// The label cannot be issued on the agreed terms: hold, never retry blindly.
export class LabelTermsError extends Error {}

// Price, payment and label are bound together: a leg is quoted and bought
// with the EasyPost key of the same mode as the Stripe payment of its order
// (live with live, test with test). A missing or other mode is refused.
export type LogisticsMode = 'TEST' | 'LIVE';
// The packed box of a quote and of a purchase are the same parcel (compared
// field by field: stored JSON does not keep key order).
export function sameParcel(a: any, b: any): boolean {
  const fields = ['lengthCm', 'widthCm', 'heightCm', 'weightKg'];
  return Boolean(a && b) && fields.every((field) => Number(a[field]) === Number(b[field]));
}

export function legModeProblem(legMode: unknown, sellerMode: unknown): string | null {
  if (sellerMode !== 'TEST' && sellerMode !== 'LIVE') return 'The payment mode of this order is unknown.';
  if (legMode !== sellerMode) return `The shipping quote was made in ${String(legMode ?? 'no').toLowerCase()} mode, the payment is in ${String(sellerMode).toLowerCase()} mode.`;
  return null;
}

export async function loadRoute(prisma: Db, market: string, direction: RouteDirection): Promise<Route | null> {
  return prisma.digitisationRoute.findUnique({ where: { market_direction: { market, direction } } });
}

export type RouteLab = { code: string; name: string; legalName?: string | null; street1?: string | null; street2?: string | null; postalCode?: string | null; city?: string | null; region?: string | null; country: string; phone?: string | null; email?: string | null; parcelPresets: unknown; enabled?: boolean };

// The packed box for this many items (the lab's parcel presets).
export function packedParcel(lab: Pick<RouteLab, 'parcelPresets'>, itemCount: number) {
  const presets = (Array.isArray(lab.parcelPresets) ? lab.parcelPresets : []) as ParcelPreset[];
  const packed = parcelFor(presets, itemCount);
  if (!packed) return { packed: null, max: maxItemsPerParcel(presets) };
  const { lengthCm, widthCm, heightCm, weightKg } = packed.preset;
  return { packed: { ...packed, box: { lengthCm, widthCm, heightCm, weightKg } }, max: maxItemsPerParcel(presets) };
}

// A rate counts only when EasyPost names its carrier account and that
// account is one of the given ones: a rate without an account is never
// attributed to one by guessing.
export function matchesRoute(rate: EpRate, route: Pick<Route, 'carrier' | 'service' | 'carrierAccountIds'>): boolean {
  if (rate.carrier !== route.carrier || rate.service !== route.service) return false;
  return Boolean(rate.carrier_account_id) && route.carrierAccountIds.includes(rate.carrier_account_id!);
}

export type RouteQuote = {
  id: string;
  leg: RouteDirection;
  carrier: string;
  service: string;
  label: string;
  deliveryDays: number | null;
  amountCents: number;
  currency: string;
  rawCents: number;
  rawCurrency: string;
  // The EasyPost mode (TEST/LIVE) the quote was made in.
  mode: string;
  expiresAt: Date;
  dropOff: DropOffInfo | null;
};

export function presentRouteQuote(row: any): RouteQuote {
  return {
    id: row.id,
    leg: row.leg,
    carrier: row.carrier,
    service: row.service,
    label: rateLabel(row.carrier, row.service),
    deliveryDays: row.deliveryDays,
    amountCents: row.amountCents,
    currency: row.currency,
    rawCents: row.rawCents,
    rawCurrency: row.rawCurrency,
    mode: row.mode,
    expiresAt: row.expiresAt,
    dropOff: row.dropOff ?? null,
  };
}

export type RouteQuoteInput = {
  userId: string | null;
  route: Route;
  lab: RouteLab;
  currency: string;
  itemCount: number;
  media: MediaLine[];
  customer: PostalAddress;
  declaredValueCents: number;
  // The EasyPost mode to quote in: the Stripe mode the order is paid in.
  // Omitted only by the admin preview (which names its own).
  mode?: LogisticsMode;
  // Whether the originals come back: the customs treatment (and so the
  // declaration and the quote) differs. Return legs are always RETURN.
  customsCase?: CustomsCase;
  // false: only compute the hash of these inputs (order creation check).
  now?: Date;
};

export function legCustomsCase(route: Pick<Route, 'direction'>, customsCase?: CustomsCase): CustomsCase {
  return route.direction === 'RETURN' ? 'RETURN' : customsCase ?? 'NO_RETURN';
}

// The transport of one leg, with everything that determines its price.
export function routeShipmentInputs(input: Omit<RouteQuoteInput, 'userId' | 'mode' | 'now'>) {
  const { packed, max } = packedParcel(input.lab, input.itemCount);
  if (!packed) throw new ShippingInputError(`We can ship up to ${max} items in one parcel - please contact us for larger collections.`);
  const labAddress = labEpAddress(input.lab);
  const customer = toEpAddress(input.customer);
  const inbound = input.route.direction === 'INBOUND';
  const from = inbound ? customer : labAddress;
  const to = inbound ? labAddress : customer;
  const hash = routeQuoteHash({
    routeId: input.route.id,
    carrierAccountIds: input.route.carrierAccountIds,
    service: `${input.route.carrier}:${input.route.service}`,
    from,
    to,
    parcel: packed.box,
    declaredValueCents: input.declaredValueCents,
    currency: input.currency,
    customsCase: legCustomsCase(input.route, input.customsCase),
  });
  return { packed, from, to, hash };
}

// Quote one leg on its route. Fresh quotes for identical inputs are reused,
// so typing does not create a shipment per keystroke.
export async function quoteRoute(prisma: Db, input: RouteQuoteInput, clientOverride?: { client: EasyPostClient; mode: string }): Promise<{ quote: RouteQuote | null; problem: string | null }> {
  const { route, lab } = input;
  const inbound = route.direction === 'INBOUND';
  const what = inbound ? 'shipping to our studio' : 'the return of your originals';
  const dropOff = inbound ? dropOffLink(route, input.customer) : null;
  if (inbound && !dropOff?.eligible) return { quote: null, problem: 'No drop-off service is set up for your country yet, so we cannot send you a label.' };
  let shipmentInputs;
  try {
    shipmentInputs = routeShipmentInputs(input);
  } catch (error) {
    if (error instanceof ShippingInputError) return { quote: null, problem: error.message };
    throw error;
  }
  const { packed, from, to, hash } = shipmentInputs;
  const { client, mode } = clientOverride ?? (await easypostFor(prisma, input.mode));
  if (input.mode && mode !== input.mode) return { quote: null, problem: 'Shipping prices are not available at the moment. Please contact us.' };
  const now = input.now ?? new Date();
  const fresh = await prisma.digitisationRateQuote.findFirst({
    where: { userId: input.userId, routeId: route.id, addressHash: hash, mode, usedAt: null, expiresAt: { gt: new Date(now.getTime() + 30 * 60_000) } },
    orderBy: { createdAt: 'desc' },
  });
  if (fresh) return { quote: presentRouteQuote(fresh), problem: null };

  const fx = await fxTable();
  const declaredUsd = convertCents(input.declaredValueCents, input.currency, 'USD', fx);
  const countries = routeCountries(route, lab);
  const customs = customsFor({
    fromCountry: countries.from,
    toCountry: countries.to,
    leg: route.direction as RouteDirection,
    media: input.media,
    declaredValueUsdCents: declaredUsd,
    signer: inbound ? input.customer.name : lab.legalName || lab.name,
    customsCase: legCustomsCase(route, input.customsCase),
    procedure: treatmentFor(route, legCustomsCase(route, input.customsCase))?.procedure ?? null,
  });
  let shipment: EpShipment;
  try {
    shipment = await client.createShipment({
      from,
      to,
      parcel: packed.parcel,
      customs,
      reference: `quote-${hash.slice(0, 12)}`,
      carrierAccounts: route.carrierAccountIds,
      options: (route.providerOptions ?? {}) as Record<string, unknown>,
      verifyFrom: inbound && from.country === 'US',
      verifyTo: !inbound && to.country === 'US',
    });
  } catch (error) {
    if (error instanceof EasyPostError && error.status < 500) return { quote: null, problem: `The carrier could not use this address for ${what}: ${error.message}` };
    throw error;
  }
  const verification = (inbound ? shipment.from_address : shipment.to_address)?.verifications?.delivery;
  if (verification && !verification.success) {
    const why = (verification.errors ?? []).map((entry) => entry.message).filter(Boolean).join(', ') || 'address not found';
    return { quote: null, problem: `The carrier cannot find your address (${why}). Please check the street, house number and postal code.` };
  }
  const rate = (shipment.rates ?? []).find((entry) => matchesRoute(entry, route) && rateCents(entry) > 0);
  // matchesRoute guarantees the rate names one of the route's accounts.
  if (!rate) {
    logger.warn({ route: route.id, messages: shipment.messages }, 'The route service returned no rate');
    return { quote: null, problem: `${rateLabel(route.carrier!, route.service!)} is not available for ${what} from this address at the moment. Please contact us.` };
  }
  if (rate.currency !== route.rateCurrency) {
    logger.error({ route: route.id, currency: rate.currency, expected: route.rateCurrency }, 'Route rate in an unexpected currency');
    return { quote: null, problem: `Prices for ${what} are not available at the moment. Please contact us.` };
  }
  const row = await prisma.digitisationRateQuote.create({
    data: {
      userId: input.userId,
      leg: route.direction,
      mode,
      labCode: lab.code,
      provider: route.provider,
      routeId: route.id,
      carrierAccountId: rate.carrier_account_id!,
      declaredValueCents: input.declaredValueCents,
      parcel: packed.box,
      dropOff,
      easypostShipmentId: shipment.id,
      easypostRateId: rate.id,
      carrier: rate.carrier,
      service: rate.service,
      deliveryDays: rate.delivery_days ?? null,
      rawCents: rateCents(rate),
      rawCurrency: rate.currency,
      // The carrier's price as quoted, converted at the ECB rate only when
      // the checkout currency differs - no buffer is added.
      amountCents: rate.currency === input.currency ? rateCents(rate) : convertCents(rateCents(rate), rate.currency, input.currency, fx),
      currency: input.currency,
      addressHash: hash,
      expiresAt: new Date(now.getTime() + RATE_QUOTE_MINUTES * 60_000),
    },
  });
  return { quote: presentRouteQuote(row), problem: null };
}

// The quote chosen at checkout, checked against the order being placed:
// same customer, route, inputs (hash) and still valid. Otherwise the
// customer must look at a new price first.
export async function chosenRouteQuote(prisma: Db, input: { quoteId: string | null | undefined; userId: string; route: Route; hash: string; now?: Date }) {
  const what = input.route.direction === 'INBOUND' ? 'shipping to our studio' : 'the return';
  if (!input.quoteId) return { row: null, problem: `Get the price for ${what} first.` };
  const row = await prisma.digitisationRateQuote.findUnique({ where: { id: String(input.quoteId) } });
  const now = input.now ?? new Date();
  if (!row || row.userId !== input.userId || row.routeId !== input.route.id || row.leg !== input.route.direction) return { row: null, problem: `Get the price for ${what} again.` };
  if (row.usedAt) return { row: null, problem: `This price was used for another order - please review the price for ${what} again.` };
  if (row.addressHash !== input.hash) return { row: null, problem: `Your address, parcel or declared value changed - please review the new price for ${what}.` };
  if (row.expiresAt <= now) return { row: null, problem: `The price for ${what} has expired - please review the new price.` };
  return { row, problem: null };
}

// Takes quotes for one order (inside its transaction). False when one was
// taken meanwhile: the customer reviews a new price.
export async function claimQuotes(tx: any, ids: string[], now = new Date()): Promise<boolean> {
  const claimed = await tx.digitisationRateQuote.updateMany({ where: { id: { in: ids }, usedAt: null }, data: { usedAt: now } });
  return claimed.count === ids.length;
}

// What the order keeps of a quote (DigitisationOrder.quote.shipping).
export function routeSnapshot(row: any) {
  return {
    rateQuoteId: row.id,
    provider: row.provider,
    routeId: row.routeId,
    carrierAccountId: row.carrierAccountId,
    mode: row.mode,
    shipmentId: row.easypostShipmentId,
    rateId: row.easypostRateId,
    carrier: row.carrier,
    service: row.service,
    amountCents: row.amountCents,
    currency: row.currency,
    rawCents: row.rawCents,
    rawCurrency: row.rawCurrency,
    declaredValueCents: row.declaredValueCents,
    parcel: row.parcel,
    dropOff: row.dropOff ?? null,
    quotedAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

// ── Buying a label on the agreed terms ──────────────────────────────────────
// The exact quoted carrier account, service and currency: re-rating and the
// purchase never move to another account, service or currency.
type Terms = { carrier: string; service: string; carrierAccountId: string; currency: string; ceilingCents: number; quotedAt: Date | null };

function bought(shipment: EpShipment | null): boolean {
  return Boolean(shipment && (shipment.postage_label?.label_url || shipment.postage_label?.label_pdf_url) && shipment.tracking_code);
}

// One label purchase on an EasyPost shipment. A purchase that was asked for
// before (and may have gone through despite a timeout) is looked up first;
// EasyPost also refuses a second purchase of the same shipment.
export async function purchaseOnTerms(prisma: Db, client: EasyPostClient, row: any, terms: Terms, insurance: string | null): Promise<EpShipment> {
  let current: EpShipment | null = null;
  if (row.purchaseRequestedAt) {
    current = await client.getShipment(row.easypostShipmentId);
    if (bought(current)) return current!;
  }
  current = current ?? (await client.getShipment(row.easypostShipmentId));
  const label = rateLabel(terms.carrier, terms.service);
  const stale = !terms.quotedAt || Date.now() - new Date(terms.quotedAt).getTime() > RATE_QUOTE_MINUTES * 60_000;
  let rates: EpRate[] = current.rates ?? [];
  // An old quote is re-rated so a price change is seen before buying.
  if (stale || !rates.some((rate) => rate.id === row.easypostRateId)) rates = (await client.rerateShipment(row.easypostShipmentId)).rates ?? [];
  const route = { carrier: terms.carrier, service: terms.service, carrierAccountIds: [terms.carrierAccountId] };
  const rate = rates.find((entry) => entry.id === row.easypostRateId && matchesRoute(entry, route)) ?? rates.find((entry) => matchesRoute(entry, route));
  if (!rate) throw new LabelTermsError(`${label} on carrier account ${terms.carrierAccountId} is no longer offered for this parcel.`);
  if (rate.currency !== terms.currency) throw new LabelTermsError(`${label} is now priced in ${rate.currency}, the quote was in ${terms.currency}.`);
  if (rateCents(rate) > terms.ceilingCents) {
    throw new LabelTermsError(`${label} now costs ${(rateCents(rate) / 100).toFixed(2)} ${rate.currency}, the quote was ${(terms.ceilingCents / 100).toFixed(2)} ${terms.currency}.`);
  }
  await prisma.digitisationShipment.update({ where: { id: row.id }, data: { purchaseRequestedAt: new Date(), easypostRateId: rate.id } });
  try {
    return await client.buyShipment(row.easypostShipmentId, rate.id, insurance);
  } catch (error) {
    // "Already bought" or a lost answer: look it up instead of guessing.
    const after = await client.getShipment(row.easypostShipmentId).catch(() => null);
    if (bought(after)) return after!;
    throw error;
  }
}

function labelData(shipment: EpShipment) {
  return {
    trackingCode: shipment.tracking_code ?? null,
    trackingUrl: shipment.tracker?.public_url ?? null,
    labelUrl: shipment.postage_label?.label_pdf_url || shipment.postage_label?.label_url || null,
    costCents: shipment.selected_rate ? rateCents(shipment.selected_rate) : null,
    costCurrency: shipment.selected_rate?.currency ?? null,
    easypostRateId: shipment.selected_rate?.id ?? null,
    forms: (shipment.forms ?? []).filter((form) => form.form_url).map((form) => ({ type: form.form_type, url: form.form_url })),
  };
}

async function insuranceFor(order: any) {
  if (!order.insured) return { insurance: null, declaredUsd: 0 };
  const declaredUsd = convertCents(order.declaredValueCents, order.currency, 'USD', await fxTable());
  return { insurance: insuranceUsd(declaredUsd), declaredUsd };
}

const ceiling = (quoted: number, approved: number | null | undefined) => Math.max(quoted, approved ?? 0);

// After verified payment: the customer's prepaid label, bought once.
export async function issueInboundLabel(prisma: Db, order: any, clientOverride?: { client: EasyPostClient; mode: string }): Promise<any> {
  const snapshot = order.quote?.shipping?.inbound;
  if (!snapshot?.routeId || !snapshot?.shipmentId) throw new LabelTermsError('The order has no quoted label to buy.');
  if (!snapshot.carrierAccountId) throw new LabelTermsError('The quote names no carrier account - no label is bought on a guessed account.');
  const modeProblem = legModeProblem(snapshot.mode, order.quote?.sellerMode);
  if (modeProblem) throw new LabelTermsError(modeProblem);
  const route = await prisma.digitisationRoute.findUnique({ where: { id: snapshot.routeId } });
  if (!route) throw new LabelTermsError(`Route ${snapshot.routeId} no longer exists.`);
  const { client, mode } = clientOverride ?? (await easypostFor(prisma, snapshot.mode));
  if (mode !== snapshot.mode) throw new LabelTermsError(`The label must be bought in ${String(snapshot.mode).toLowerCase()} mode.`);
  let row = await prisma.digitisationShipment.findFirst({ where: { orderId: order.id, direction: 'INBOUND', routeId: { not: null }, status: { not: 'CANCELLED' } } });
  if (!row) {
    row = await prisma.digitisationShipment.create({
      data: {
        orderId: order.id,
        direction: 'INBOUND',
        mode: snapshot.mode,
        provider: snapshot.provider ?? 'EASYPOST',
        routeId: snapshot.routeId,
        carrierAccountId: snapshot.carrierAccountId,
        carrier: snapshot.carrier,
        service: snapshot.service,
        easypostShipmentId: snapshot.shipmentId,
        easypostRateId: snapshot.rateId,
        quotedCents: snapshot.rawCents,
        quotedCurrency: snapshot.rawCurrency,
        dropOff: snapshot.dropOff ?? dropOffLink(route, order.pickupAddress),
      },
    });
  }
  if (row.status !== 'CREATED') return row;
  const { insurance, declaredUsd } = await insuranceFor(order);
  const shipment = await purchaseOnTerms(
    prisma,
    client,
    row,
    { carrier: snapshot.carrier, service: snapshot.service, carrierAccountId: snapshot.carrierAccountId, currency: snapshot.rawCurrency, ceilingCents: ceiling(snapshot.rawCents, row.approvedCostCents), quotedAt: snapshot.quotedAt ? new Date(snapshot.quotedAt) : null },
    insurance,
  );
  const data = labelData(shipment);
  return prisma.digitisationShipment.update({
    where: { id: row.id },
    data: {
      status: 'LABEL_PURCHASED',
      ...data,
      insuredCents: insurance ? declaredUsd : null,
      lastError: null,
      events: [{ at: new Date().toISOString(), status: 'LABEL_PURCHASED', message: `Prepaid label issued (${rateLabel(row.carrier, row.service)})` }],
    },
  });
}

const ORDER_INCLUDE = { lines: true, user: { select: { email: true, profile: { select: { displayName: true, notificationEmail: true } } } } } as const;

function dropOffSentence(dropOff: DropOffInfo | null | undefined, carrier: string): string {
  return dropOff?.url ? `Hand it in at a ${dropOff.carrierName ?? carrier} drop-off point (find one near you: ${dropOff.url}).` : `Hand it in at a ${carrier} drop-off point.`;
}

async function holdOrder(tx: any, order: any, subject: string, body: string) {
  const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: 'PAID' }, data: { status: 'ON_HOLD', shippingRetryAt: null } });
  if (!moved.count) return false;
  await tx.orderEvent.create({
    data: { orderId: order.id, type: 'ON_HOLD', message: 'We are checking your shipping label with the carrier and will contact you shortly. You will not be charged anything more.' },
  });
  await openSystemTicket(tx, order, subject, body);
  return true;
}

// One pass of the label job for paid drop-off orders. Each order is leased
// by a conditional update, so two API pods never buy the same label.
export async function runDropOffLabels(prisma: Db, now = new Date(), clientOverride?: { client: EasyPostClient; mode: string }) {
  const result = { issued: 0, failed: 0, onHold: 0 };
  const due = await prisma.digitisationOrder.findMany({
    where: { status: 'PAID', deliveryMethod: 'DROP_OFF', shippingAttempts: { lt: MAX_SHIPPING_ATTEMPTS }, OR: [{ shippingRetryAt: null }, { shippingRetryAt: { lte: now } }] },
    include: ORDER_INCLUDE,
    orderBy: { paidAt: 'asc' },
    take: 10,
  });
  for (const order of due) {
    const attempts = order.shippingAttempts + 1;
    const leased = await prisma.digitisationOrder.updateMany({
      where: { id: order.id, status: 'PAID', shippingAttempts: order.shippingAttempts },
      data: { shippingAttempts: attempts, shippingRetryAt: new Date(now.getTime() + 10 * 60_000) },
    });
    if (!leased.count) continue;
    try {
      const shipment = await issueInboundLabel(prisma, order, clientOverride);
      await prisma.$transaction(async (tx: any) => {
        const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: 'PAID' }, data: { status: 'LABEL_READY', shippingRetryAt: null, shippingError: null } });
        if (!moved.count) return;
        const carrier = rateLabel(shipment.carrier, shipment.service);
        const forms = Array.isArray(shipment.forms) && shipment.forms.length ? ' Print the customs documents too and put them in the pouch on the box.' : '';
        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            type: 'LABEL_READY',
            message: `Your prepaid ${carrier} label is ready. Print it and the packing slip from this page, put the slip in the box and stick the label on the outside.${forms} ${dropOffSentence(shipment.dropOff, shipment.carrier)} Tracking number ${shipment.trackingCode ?? '-'}.`,
            data: { shipmentId: shipment.id, trackingCode: shipment.trackingCode },
          },
        });
        await queueCustomerMail(tx, 'LABEL_READY', { ...order, status: 'LABEL_READY' }, {
          carrier,
          trackingUrl: shipment.trackingUrl ?? `${getFrontendUrl()}/library/digitise/orders/${order.number}`,
          dropOffUrl: shipment.dropOff?.url ?? `${getFrontendUrl()}/library/digitise/orders/${order.number}`,
        });
      });
      result.issued++;
    } catch (error: any) {
      const message = String(error?.message ?? error).slice(0, 500);
      if (error instanceof LabelTermsError) {
        logger.warn({ order: order.number, error: message }, 'Drop-off label held: terms changed');
        await prisma.$transaction(async (tx: any) => {
          await tx.digitisationOrder.update({ where: { id: order.id }, data: { shippingError: message } });
          await tx.digitisationShipment.updateMany({ where: { orderId: order.id, direction: 'INBOUND', status: 'CREATED' }, data: { lastError: message } });
          if (await holdOrder(tx, order, `Label for ${order.number} cannot be issued on the quoted terms`, `${message}\n\nNo other carrier was used and the customer was not charged more. Accept the new price (the lab pays the difference) with "Issue label again" and an approved cost, or refund the order.`)) result.onHold++;
        });
        result.failed++;
        continue;
      }
      const retryAt = nextRetryAt(attempts, now);
      logger.warn({ order: order.number, attempts, error: message }, 'Drop-off label purchase failed');
      await prisma.$transaction(async (tx: any) => {
        await tx.digitisationOrder.update({ where: { id: order.id }, data: { shippingError: message, shippingRetryAt: retryAt } });
        if (attempts === 1 || !retryAt) {
          await tx.orderEvent.create({ data: { orderId: order.id, type: 'SHIPPING_ERROR', customerVisible: false, message: `Label purchase failed (attempt ${attempts}): ${message}`, data: { attempts } } });
        }
        if (!retryAt && (await holdOrder(tx, order, `Label could not be issued for ${order.number}`, `The label purchase failed ${attempts} times.\n\nLast error: ${message}\n\nThe purchase request is looked up before any new attempt, so pressing "Issue label again" never buys a second label.`))) result.onHold++;
      });
      result.failed++;
    }
  }
  return result;
}

let running = false;
export function kickDropOffLabels(prisma: Db) {
  if (running) return;
  running = true;
  runDropOffLabels(prisma)
    .then((result) => (result.issued || result.failed) && logger.info(result, 'digitisation drop-off labels'))
    .catch((error) => logger.error({ error }, 'digitisation drop-off labels failed'))
    .finally(() => {
      running = false;
    });
}

export function scheduleDropOffLabels(prisma: Db): void {
  const timer = setInterval(() => kickDropOffLabels(prisma), 2 * 60_000);
  timer.unref?.();
  setTimeout(() => kickDropOffLabels(prisma), 40_000).unref?.();
}

// ── Return of the originals ─────────────────────────────────────────────────
// Bought by the lab when the originals are ready to go back, only if the
// customer asked for them. Same carrier, account and service as quoted at
// checkout; a higher price needs an admin's approval (the lab pays it).
export async function issueReturnLabel(prisma: Db, order: any, lab: RouteLab, actorId: string, options: { approvedCostCents?: number | null; clientOverride?: { client: EasyPostClient; mode: string } } = {}) {
  if (order.deliveryMethod !== 'DROP_OFF' && order.deliveryMethod !== 'OWN_CARRIER') throw new ShippingInputError('This order ships with the courier flow.');
  if (order.returnMethod === 'OWN_LABEL') throw new ShippingInputError('The customer sends their own return label - hand the parcel over to their carrier instead.');
  if (order.originalsChoice !== 'RETURN') {
    throw new ShippingInputError(`The customer chose to ${order.originalsChoice === 'DONATE' ? 'donate' : 'dispose of'} the originals - there is no return shipment.`);
  }
  if (!RETURN_READY_STATUSES.includes(order.status)) throw new ShippingInputError('The originals can be sent back once the parcel has arrived at the lab.');
  const snapshot = order.quote?.shipping?.return;
  if (!snapshot?.routeId) throw new ShippingInputError('No return shipping was quoted for this order.');
  if (!snapshot.carrierAccountId) throw new ShippingInputError('The return quote names no carrier account - no label is bought on a guessed account.');
  const modeProblem = legModeProblem(snapshot.mode, order.quote?.sellerMode);
  if (modeProblem) throw new ShippingInputError(modeProblem);
  const route: Route | null = await prisma.digitisationRoute.findUnique({ where: { id: snapshot.routeId } });
  if (!route) throw new ShippingInputError(`Route ${snapshot.routeId} no longer exists.`);
  // The order's mode, never the currently active one.
  const { client, mode } = options.clientOverride ?? (await easypostFor(prisma, snapshot.mode));
  if (mode !== snapshot.mode) throw new ShippingInputError(`The return label must be bought in ${String(snapshot.mode).toLowerCase()} mode.`);
  const pinned = { carrier: snapshot.carrier, service: snapshot.service, carrierAccountIds: [snapshot.carrierAccountId] };

  let row = await prisma.digitisationShipment.findFirst({ where: { orderId: order.id, direction: 'RETURN', status: { not: 'CANCELLED' } } });
  if (row && row.status !== 'CREATED') throw new ShippingInputError('A return label exists already.');
  if (!row) {
    const customer: PostalAddress = order.returnAddress ?? order.pickupAddress;
    const media: MediaLine[] = (order.quote?.lines ?? []).map((line: any) => ({ sku: line.sku, quantity: line.quantity }));
    const { packed, from, to } = routeShipmentInputs({ route, lab, currency: order.currency, itemCount: Number(order.quote?.itemCount ?? 1), media, customer, declaredValueCents: order.declaredValueCents, customsCase: 'RETURN' });
    // The quoted parcel: a changed lab preset is not bought silently.
    if (!sameParcel(packed.box, snapshot.parcel)) {
      throw new ShippingInputError('The packed parcel differs from the one quoted at checkout - check the lab parcel presets, or approve the return label by hand.');
    }
    const declaredUsd = convertCents(order.declaredValueCents, order.currency, 'USD', await fxTable());
    const shipment = await client.createShipment({
      from,
      to,
      parcel: packed.parcel,
      customs: customsFor({ fromCountry: from.country, toCountry: to.country, leg: 'RETURN', media, declaredValueUsdCents: declaredUsd, signer: lab.legalName || lab.name, customsCase: 'RETURN', procedure: treatmentFor(route, 'RETURN')?.procedure ?? null }),
      reference: order.number,
      carrierAccounts: [snapshot.carrierAccountId],
      options: (route.providerOptions ?? {}) as Record<string, unknown>,
    });
    const rate = (shipment.rates ?? []).find((entry) => matchesRoute(entry, pinned));
    row = await prisma.digitisationShipment.create({
      data: {
        orderId: order.id,
        direction: 'RETURN',
        mode,
        provider: route.provider,
        routeId: route.id,
        carrierAccountId: snapshot.carrierAccountId,
        carrier: snapshot.carrier,
        service: snapshot.service,
        easypostShipmentId: shipment.id,
        easypostRateId: rate?.id ?? null,
        quotedCents: snapshot.rawCents,
        quotedCurrency: snapshot.rawCurrency,
      },
    });
  }
  if (options.approvedCostCents && options.approvedCostCents > (row.approvedCostCents ?? 0)) {
    row = await prisma.digitisationShipment.update({ where: { id: row.id }, data: { approvedCostCents: Math.trunc(options.approvedCostCents) } });
  }
  const { insurance, declaredUsd } = await insuranceFor(order);
  let shipment: EpShipment;
  try {
    shipment = await purchaseOnTerms(
      prisma,
      client,
      row,
      // A fresh shipment: its rates are current.
      { carrier: snapshot.carrier, service: snapshot.service, carrierAccountId: snapshot.carrierAccountId, currency: snapshot.rawCurrency, ceilingCents: ceiling(snapshot.rawCents, row.approvedCostCents), quotedAt: row.createdAt },
      insurance,
    );
  } catch (error: any) {
    await prisma.digitisationShipment.update({ where: { id: row.id }, data: { lastError: String(error?.message ?? error).slice(0, 500) } });
    throw error;
  }
  const carrier = rateLabel(row.carrier, row.service);
  return prisma.$transaction(async (tx: any) => {
    const updated = await tx.digitisationShipment.update({
      where: { id: row.id },
      data: { status: 'LABEL_PURCHASED', ...labelData(shipment), insuredCents: insurance ? declaredUsd : null, lastError: null, events: [{ at: new Date().toISOString(), status: 'LABEL_PURCHASED', message: `Return label bought (${carrier})` }] },
    });
    const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: order.status }, data: { status: 'RETURN_SHIPPED' } });
    if (!moved.count) throw new ShippingInputError('The order changed meanwhile - please reload.');
    await tx.orderEvent.create({
      data: { orderId: order.id, type: 'RETURN_SHIPPED', actorId, message: `Your originals are on their way back with ${carrier}.${updated.trackingCode ? ` Tracking number ${updated.trackingCode}.` : ''}`, data: { shipmentId: updated.id, trackingCode: updated.trackingCode } },
    });
    await queueCustomerMail(tx, 'RETURN_SHIPPED', { ...order, status: 'RETURN_SHIPPED' }, { carrier, trackingUrl: updated.trackingUrl ?? `${getFrontendUrl()}/library/digitise/orders/${order.number}` });
    return updated;
  });
}
