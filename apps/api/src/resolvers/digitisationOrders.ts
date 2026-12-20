import Stripe from 'stripe';
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '@my-music-coach/database';
import { requireAuth, requireRole } from '../middleware/auth.js';
import type { GraphQLContext } from '../types.js';
import { QuoteError, computeQuote } from '../lib/digitisationPricing.js';
import { POLICY_KINDS, currentPolicy } from '../lib/policyDocuments.js';
import {
  ORIGINALS_CHOICES,
  OrderInputError,
  STATUS_LABELS,
  checkoutTotals,
  customerCanCancel,
  DELIVERY_METHOD_FOR,
  RETURN_METHOD_FOR,
  formatOrderNumber,
  orderSteps,
  parseShippingChoice,
  labAddressLines,
  validateAddress,
  type OrderStatus,
  type ShippingChoice,
  type OriginalsChoice,
} from '../lib/digitisationOrders.js';
import { digitisationOrderMail } from '../lib/digitisationMail.js';
import { SHIPMENT_STATUS_LABELS, ShippingInputError, rateLabel } from '../lib/digitisationShipping.js';
import { ShippingUnavailableError, buyReturnLabel, kickShippingBookings, runShippingBookings } from '../lib/digitisationShippingService.js';
import {
  LabelTermsError,
  legModeProblem,
  sameParcel,
  chosenRouteQuote,
  claimQuotes,
  issueReturnLabel,
  kickDropOffLabels,
  loadRoute,
  presentRouteQuote,
  quoteRoute,
  routeShipmentInputs,
  routeSnapshot,
  runDropOffLabels,
  type RouteLab,
} from '../lib/digitisationDropOff.js';
import { customsCaseFor, customsCaseStatus, hasPhysicalCopies, hasWetCleaned, importChargesEstimate, isCrossBorder, type CustomsCase, type Route } from '../lib/digitisationRoutes.js';
import { convertCents, fxTable } from '../lib/fxRates.js';
import { DIGITISATION_COUNTRIES } from '../lib/digitisationPricing.js';
import type { PostalAddress } from '../lib/digitisationOrders.js';
import { enqueueMail, recipientAddresses } from '../lib/mailOutbox.js';
import { currentPriceList, digitisationEnabled } from './digitisation.js';
import {
  MERCHANTS,
  chPilotEnabled,
  checkDigitisationSession,
  keyIsLive,
  merchantAccountId,
  merchantForNewOrder,
  apollonKeyMode,
  apollonLiveMarkets,
  apollonActiveLiveMarkets,
  apollonPilotMarkets,
  merchantOf,
  merchantSecretKey,
  keyMode as stripeKeyMode,
  merchantStripeProvider,
  merchantWebhookSecrets,
  orderSellerMode,
  stripeForOrder,
  merchantWebhookSecret,
  NEW_ORDER_DELIVERY,
  BRAND,
  sellerInfo,
  stripeForMerchant,
  verifyMerchantAccount,
  type Merchant,
  type MerchantCode,
} from '../lib/digitisationMerchants.js';
import { linkToken } from '../lib/signedLinks.js';
import { getFrontendUrl } from './payments.js';
import { logger } from '../utils/logger.js';

// Digitisation orders (docs/plans/digitisation-service.md, slice 3): the
// checkout preview, order creation with a Stripe Checkout Session, payment
// (webhook or success-page reconcile), cancellation with full refund before
// the shipping label is issued, and the customer's order pages. New orders
// ship with a prepaid drop-off label on their route (lib/digitisationDropOff.ts). Every step writes
// an OrderEvent (append-only timeline).

type Prisma = GraphQLContext['prisma'];

const badInput = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};
const notFound = (): never => {
  throw new GraphQLError('Order not found.', { extensions: { code: 'NOT_FOUND' } });
};

// Overridable for integration tests (no real Stripe calls there).
export const stripeProvider = {
  get(): Stripe {
    if (!process.env.STRIPE_SECRET_KEY) {
      throw new GraphQLError('Online payment is not configured.', { extensions: { code: 'SERVICE_UNAVAILABLE' } });
    }
    return new Stripe(process.env.STRIPE_SECRET_KEY);
  },
};
// The LLC's Stripe client of lib/digitisationMerchants.ts is this one, so a
// test that replaces stripeProvider covers both.
merchantStripeProvider.llc = () => stripeProvider.get();

// The current documents of the order's seller: the LLC's terms for LLC
// orders, Apollon Care AG's for Swiss pilot orders.
async function currentPolicies(prisma: Prisma, merchant: Merchant) {
  const now = new Date();
  const published = await prisma.policyDocument.findMany({ where: { publishedAt: { not: null, lte: now }, effectiveAt: { lte: now } } });
  return POLICY_KINDS.filter((entry) => merchant.policyKinds.includes(entry.kind))
    .map((entry) => currentPolicy(published, entry.kind, now))
    .filter((doc): doc is NonNullable<typeof doc> => Boolean(doc))
    .map((doc) => ({ id: doc.id, kind: doc.kind, version: doc.version, title: doc.title, required: merchant.requiredPolicyKinds.includes(doc.kind) }));
}

// Everything checkout needs to know, computed on the server: the quote,
// the route and lab, the quoted transport of each leg, estimated import
// charges, insurance and the documents to accept. `problems` lists why an
// order cannot be placed right now. With `addresses`, the chosen quotes
// must have been made for exactly these addresses, parcel and declared
// value, and still be valid (createDigitisationOrder).
async function prepareCheckout(prisma: Prisma, input: any, user: GraphQLContext['user'], addresses?: { sender: PostalAddress; ret: PostalAddress | null }) {
  const problems: string[] = [];
  const isAdmin = user?.role === 'ADMIN';

  const list = await currentPriceList(prisma);
  let quote;
  try {
    quote = computeQuote(input ?? {}, list.table, list.rules);
  } catch (error) {
    if (error instanceof QuoteError) return badInput(error.message);
    throw error;
  }
  // Who sells this order (settings only: pilot markets go to Apollon Care
  // AG, never back to the LLC) and whether it can be taken now: live
  // orders only in explicitly activated markets, otherwise admin test
  // orders on Apollon's TEST key; closed for everybody else.
  const keyMode = apollonKeyMode();
  const market = DIGITISATION_COUNTRIES.find((entry) => entry.code === quote.country);
  const routing = merchantForNewOrder(quote.country, quote.currency, {
    pilotEnabled: await chPilotEnabled(prisma),
    pilotMarkets: await apollonPilotMarkets(prisma),
    // Activated markets whose activation was made with the credentials
    // installed now: a changed key or account never re-opens a market.
    liveMarkets: await apollonActiveLiveMarkets(prisma),
    apollonKeyLive: keyMode == null ? null : keyMode === 'LIVE',
    isAdmin,
    marketCurrency: market?.currency,
    marketName: market?.name,
  });
  const merchant = routing.merchant ?? MERCHANTS.APOLLON_CH;
  const pilot = merchant.code === 'APOLLON_CH';
  if (routing.problem) problems.push(routing.problem);
  else if (!pilot && !(await digitisationEnabled(prisma)) && !isAdmin) problems.push('The digitisation service is not open yet.');
  if (pilot && routing.merchant && (!merchantSecretKey('APOLLON_CH') || !merchantAccountId('APOLLON_CH'))) {
    problems.push('Payment for Swiss orders is not available at the moment.');
  }
  if (quote.unavailable.length) problems.push(`Not available at the moment: ${quote.unavailable.join(', ')}.`);
  // The Stripe mode the order is paid in (Apollon: by routing; LLC: its
  // key). Every shipping leg is quoted and bought with the EasyPost key of
  // the same mode: live with live, test with test.
  const llcKey = process.env.STRIPE_SECRET_KEY?.trim();
  const sellerMode = routing.mode ?? (merchant.code === 'LLC' && llcKey ? stripeKeyMode(llcKey) : null);
  if (routing.merchant && !sellerMode) problems.push('Payment is not available at the moment.');

  const originals = String(input?.originals ?? 'RETURN') as OriginalsChoice;
  // Originals that stay with the lab are a definitive import, not a temporary one.
  const inboundCase: CustomsCase = customsCaseFor(originals);
  if (!ORIGINALS_CHOICES.includes(originals)) badInput('Choose what happens to your originals.');
  const wantReturn = originals === 'RETURN';
  const declaredValueCents = Math.trunc(Number(input?.declaredValueCents ?? 0));
  // Our prepaid label, or the customer's own carrier - per leg.
  let inboundShipping: ShippingChoice;
  let returnShipping: ShippingChoice | null;
  try {
    inboundShipping = parseShippingChoice(input?.inboundShipping);
    returnShipping = wantReturn ? parseShippingChoice(input?.returnShipping) : null;
  } catch (error) {
    if (error instanceof OrderInputError) return badInput(error.message);
    throw error;
  }
  const ownInbound = inboundShipping === 'OWN';
  const ownReturn = returnShipping === 'OWN';

  // The routes of this market. A route that has not passed its live checks
  // is off: no checkout on our label. Admins may try a configured route only
  // on a test order (Stripe test payment, EasyPost test labels, nothing is
  // bought). A leg the customer ships with their own carrier needs no route
  // of ours (user decision 2026-12-20): the route row still names the lab.
  const inboundRoute = await loadRoute(prisma, quote.country, 'INBOUND');
  const returnRoute = wantReturn ? await loadRoute(prisma, quote.country, 'RETURN') : null;
  const lab: (RouteLab & { name: string; enabled: boolean }) | null = inboundRoute ? await prisma.digitisationLab.findUnique({ where: { code: inboundRoute.labCode } }) : null;
  const adminTrial = isAdmin && sellerMode === 'TEST';
  const usable = (route: Route | null) => Boolean(route && (route.enabled || (adminTrial && route.carrier && route.service && route.carrierAccountIds.length)));
  const country = DIGITISATION_COUNTRIES.find((entry) => entry.code === quote.country)?.name ?? quote.country;
  if (!lab) problems.push(`We cannot accept parcels from ${country} yet.`);
  else if (!lab.enabled) problems.push('We cannot accept parcels at the moment.');
  // One message per leg, naming the choices that do work (the checkout's
  // labels: "My own carrier", "My own prepaid label").
  else if (!ownInbound && !usable(inboundRoute)) problems.push(`Our prepaid label is not available in ${country} yet. To send us your parcel, choose "My own carrier" - or contact us.`);
  if (wantReturn && !ownReturn && !usable(returnRoute)) problems.push(`Our prepaid return label is not available for ${country} yet. To get your originals back, choose "My own prepaid label" - or choose donation or recycling.`);
  if (returnRoute && inboundRoute && returnRoute.labCode !== inboundRoute.labCode) problems.push('Shipping is not configured correctly for your country - please contact us.');

  // Quotes: checked strictly when placing the order, shown when valid for
  // the summary.
  const media = quote.lines.map((line) => ({ sku: line.sku, quantity: line.quantity }));
  const legQuote = async (route: Route | null, id: unknown, customer: PostalAddress | null) => {
    if (!route || !lab || !user) return null;
    if (addresses && customer) {
      let hash: string;
      try {
        hash = routeShipmentInputs({ route, lab, currency: quote.currency, itemCount: quote.itemCount, media, customer, declaredValueCents, customsCase: inboundCase }).hash;
      } catch (error) {
        if (error instanceof ShippingInputError) {
          problems.push(error.message);
          return null;
        }
        throw error;
      }
      // At least 31 minutes left: the payment page stays open 30.
      const checked = await chosenRouteQuote(prisma, { quoteId: id as string, userId: user.id, route, hash, now: new Date(Date.now() + 31 * 60_000) });
      if (checked.problem) problems.push(checked.problem);
      else if (checked.row && legModeProblem(checked.row.mode, sellerMode)) {
        problems.push('The shipping price was made in another payment mode - please review the price again.');
        return null;
      }
      return checked.row ? presentRouteQuote(checked.row) : null;
    }
    if (!id) return null;
    const row = await prisma.digitisationRateQuote.findUnique({ where: { id: String(id) } });
    return row && row.userId === user.id && row.routeId === route.id && row.mode === sellerMode && row.expiresAt > new Date() ? presentRouteQuote(row) : null;
  };
  const inboundQuote = ownInbound ? null : await legQuote(inboundRoute, input?.inboundRateId, addresses?.sender ?? null);
  const returnQuote = wantReturn && !ownReturn ? await legQuote(returnRoute, input?.returnRateId, addresses ? addresses.ret ?? addresses.sender : null) : null;

  // Estimated import charges of cross-border legs, kept apart from transport
  // and from each other (duty, tax, brokerage). The inbound treatment
  // depends on whether the originals come back; the return leg is always
  // the returned originals. No treatment means unknown charges, not zero.
  type ImportCharge = NonNullable<ReturnType<typeof importChargesEstimate>> & { leg: 'INBOUND' | 'RETURN' };
  const importCharges: ImportCharge[] = [];
  // Each customs case is an option of its own: closed until its treatment
  // was confirmed by a real clearance - returning originals does not by
  // itself qualify them for temporary importation (or duty-free re-entry),
  // and wet-cleaned records need a treatment confirmed for them.
  const wetCleaned = hasWetCleaned(quote.lines);
  // Orders across a border are digital-only, whoever sells them: no USB
  // stick or CD copy until their customs treatment and charges are
  // confirmed. Physical originals go back only on a cleared return route.
  if (lab && quote.country !== lab.country && hasPhysicalCopies(quote.lines)) {
    problems.push(`USB sticks and CD copies cannot be sent to ${country} yet - your files are delivered as downloads. Remove them to continue.`);
  }
  if (lab) {
    const fx = await fxTable();
    for (const [leg, route, customsCase] of [['INBOUND', inboundRoute, inboundCase], ['RETURN', returnRoute, 'RETURN']] as const) {
      if (!route || !isCrossBorder(route, lab)) continue;
      // A leg on our label that is not available is reported above, once,
      // with the choices that work - no second message about its customs.
      if (!usable(route)) continue;
      // With their own carrier the customer handles export, import and
      // their charges themselves (terms: duties paid by the sender).
      if ((leg === 'INBOUND' && ownInbound) || (leg === 'RETURN' && ownReturn)) continue;
      const status = customsCaseStatus(route, customsCase as CustomsCase, { wetCleaned, trial: adminTrial });
      if (!status.open) {
        const message =
          customsCase === 'NO_RETURN'
            ? `Donating or recycling the originals is not available for parcels from ${country} yet - choose to get them back, or contact us.`
            : status.reason === 'WET_CLEANED'
              ? `We cannot send wet-cleaned records back to ${country} yet: their customs treatment is not confirmed. Choose donation or recycling, or order the vinyl separately.`
              : `Returning originals to ${country} is not available yet: the customs treatment is not confirmed. Choose donation or recycling, or contact us.`;
        if (!problems.includes(message)) problems.push(message);
        continue;
      }
      const valueNeeded = 'Enter the value of your recordings: it goes on the customs declaration.';
      if (addresses && declaredValueCents <= 0 && !problems.includes(valueNeeded)) problems.push(valueNeeded);
      const estimate = importChargesEstimate(route, customsCase as CustomsCase, Math.max(0, declaredValueCents), (cents, from) => convertCents(cents, from, quote.currency, fx));
      if (estimate) importCharges.push({ leg, ...estimate });
    }
  }

  let totals;
  try {
    totals = checkoutTotals(quote, {
      labCountry: lab?.country ?? 'CH',
      originals,
      declaredValueCents,
      insured: input?.insured === true,
      rules: list.rules,
      inboundShipping,
      returnShipping: returnShipping ?? undefined,
      shipping: {
        inbound: inboundQuote ? { amountCents: inboundQuote.amountCents, label: inboundQuote.label, rawCents: inboundQuote.rawCents, rawCurrency: inboundQuote.rawCurrency } : null,
        ret: returnQuote ? { amountCents: returnQuote.amountCents, label: returnQuote.label, rawCents: returnQuote.rawCents, rawCurrency: returnQuote.rawCurrency } : null,
      },
      importCharges: importCharges.filter((charge) => charge.charged),
    });
  } catch (error) {
    if (error instanceof OrderInputError) return badInput(error.message);
    throw error;
  }

  const policies = await currentPolicies(prisma, merchant);
  const missing = merchant.requiredPolicyKinds.filter((kind) => !policies.some((doc) => doc.kind === kind));
  if (missing.length) problems.push('Our terms are not published yet.');

  return {
    quote,
    totals,
    originals,
    lab,
    media,
    routes: { inbound: inboundRoute, ret: returnRoute },
    quotes: { inbound: inboundQuote, ret: returnQuote },
    shippingChoice: { inbound: inboundShipping, ret: returnShipping },
    importCharges,
    declaredValueCents,
    adminTrial: adminTrial && !ownInbound && !(inboundRoute?.enabled ?? false),
    customsDeclaration: Boolean(!ownInbound && inboundRoute && lab && isCrossBorder(inboundRoute, lab)),
    // The customer ships across a border with their own carrier: they
    // declare the parcel and pay duties and taxes (DDP).
    ownCrossBorder: Boolean(lab && quote.country !== lab.country && (ownInbound || ownReturn)),
    // Whether our prepaid label can be chosen for each leg: the checkout
    // offers only what works and starts on the customer's own carrier where
    // our label is not open yet (2026-12-20), instead of an error message.
    labelInboundAvailable: Boolean(lab?.enabled && usable(inboundRoute)),
    labelReturnAvailable: Boolean(lab?.enabled && usable(wantReturn ? returnRoute : await loadRoute(prisma, quote.country, 'RETURN'))),
    merchant,
    pilot,
    // false: nobody sells to this country right now (Swiss pilot off).
    routed: Boolean(routing.merchant),
    // The Stripe mode the order is sold in; its shipping legs share it.
    sellerMode,
    priceVersionId: list.version.id,
    policies,
    problems,
  };
}

// Recordings ready: the customer can download the ZIP from these statuses.
const FILES_STATUSES = ['FILES_READY', 'RETURN_SHIPPED', 'COMPLETED'];

export function presentOrder(order: any, viewer: { id: string; role: string }) {
  const isAdmin = viewer.role === 'ADMIN';
  const merchant = merchantOf(order.merchant);
  const accepted = Array.isArray(order.acceptedPolicies) ? order.acceptedPolicies : [];
  const recordings = (order.libraryItems ?? []).filter((item: any) => !item.hiddenAt && item.uploadedById === order.userId);
  const owner = order.userId === viewer.id;
  return {
    seller: { ...sellerInfo(merchant, accepted, order.deliveryMethod ?? 'COURIER_PICKUP'), mode: order.quote?.sellerMode ?? null },
    deliveryMethod: order.deliveryMethod ?? 'COURIER_PICKUP',
    // LABEL or OWN_LABEL; orders from before 074 that return originals: LABEL.
    returnMethod: order.returnMethod ?? (order.originalsChoice === 'RETURN' ? 'LABEL' : null),
    steps: orderSteps(order.deliveryMethod),
    ownShipment: order.ownShipment ?? null,
    returnLabel: order.returnLabel
      ? {
          name: order.returnLabel.name,
          carrier: order.returnLabel.carrier ?? null,
          trackingNumber: order.returnLabel.trackingNumber ?? null,
          uploadedAt: order.returnLabel.uploadedAt,
          // The file, for the owner and the lab (signed, 6 hours).
          url: owner || isAdmin ? `/api/digitisation/orders/${encodeURIComponent(order.number)}/return-label?t=${linkToken('return-label', order.id)}` : null,
        }
      : null,
    canReportShipment: owner && order.deliveryMethod === 'OWN_CARRIER' && ['AWAITING_PARCEL', 'IN_TRANSIT'].includes(order.status),
    canUploadReturnLabel: owner && order.returnMethod === 'OWN_LABEL' && !['COMPLETED', 'CANCELLED', 'REFUNDED', 'PENDING_PAYMENT'].includes(order.status),
    recordings: recordings.map((item: any) => ({ id: item.id, title: item.title })),
    // Signed for the owner (and admins): the route needs no sign-in.
    zipUrl:
      (owner || isAdmin) && recordings.length && FILES_STATUSES.includes(order.status)
        ? `/api/digitisation/orders/${encodeURIComponent(order.number)}/recordings.zip?t=${linkToken('order-zip', order.id)}`
        : null,
    id: order.id,
    number: order.number,
    status: order.status,
    statusLabel: STATUS_LABELS[order.status as OrderStatus] ?? order.status,
    labCode: order.labCode,
    country: order.country,
    currency: order.currency,
    originalsChoice: order.originalsChoice,
    pickupAddress: order.pickupAddress,
    returnAddress: order.returnAddress,
    pickupDate: order.pickupDate,
    declaredValueCents: order.declaredValueCents,
    insured: order.insured,
    totalCents: order.totalCents,
    shippingEstimated: Boolean(order.quote?.shippingEstimated),
    itemCount: order.quote?.itemCount ?? 0,
    lines: [...(order.lines ?? [])].sort((a: any, b: any) => a.position - b.position),
    shipments: [...(order.shipments ?? [])]
      .sort((a: any, b: any) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((shipment: any) => ({
        id: shipment.id,
        direction: shipment.direction,
        carrier: shipment.carrier,
        service: shipment.service,
        label: rateLabel(shipment.carrier, shipment.service),
        status: shipment.status,
        statusLabel: SHIPMENT_STATUS_LABELS[shipment.status] ?? shipment.status,
        trackingCode: shipment.trackingCode,
        trackingUrl: shipment.trackingUrl,
        // The customer prints the inbound label and its customs papers;
        // return labels stay with the lab.
        labelUrl: isAdmin || shipment.direction === 'INBOUND' ? shipment.labelUrl : null,
        forms: isAdmin || shipment.direction === 'INBOUND' ? (Array.isArray(shipment.forms) ? shipment.forms : []) : [],
        dropOff: shipment.direction === 'INBOUND' ? shipment.dropOff ?? null : null,
        pickupConfirmation: shipment.pickupConfirmation,
        events: Array.isArray(shipment.events) ? shipment.events : [],
        lastError: isAdmin ? shipment.lastError : null,
        createdAt: shipment.createdAt,
      })),
    shippingError: isAdmin ? order.shippingError ?? null : null,
    shippingAttempts: isAdmin ? order.shippingAttempts ?? 0 : null,
    acceptedPolicies: order.acceptedPolicies,
    customerNotes: order.customerNotes,
    canCancel: customerCanCancel(order.status),
    canPay: order.status === 'PENDING_PAYMENT',
    paidAt: order.paidAt,
    cancelledAt: order.cancelledAt,
    refundedAt: order.refundedAt,
    createdAt: order.createdAt,
    events: (order.events ?? [])
      .filter((event: any) => isAdmin || event.customerVisible)
      .sort((a: any, b: any) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((event: any) => ({ id: event.id, type: event.type, message: event.message, customerVisible: event.customerVisible, createdAt: event.createdAt })),
    customer: isAdmin && order.user ? { id: order.user.id, email: order.user.email, name: order.user.profile?.displayName ?? null } : null,
  };
}

export const ORDER_INCLUDE = {
  lines: true,
  events: true,
  shipments: true,
  libraryItems: { select: { id: true, title: true, hiddenAt: true, uploadedById: true } },
  user: { select: { id: true, email: true, profile: { select: { displayName: true, notificationEmail: true } } } },
} as const;

export async function loadOrder(prisma: Prisma, number: string, viewer: { id: string; role: string }) {
  const order = await prisma.digitisationOrder.findUnique({ where: { number: String(number) }, include: ORDER_INCLUDE });
  if (!order || (order.userId !== viewer.id && viewer.role !== 'ADMIN')) notFound();
  return order!;
}

async function queueOrderMail(
  tx: any,
  kind: 'ORDER_CONFIRMED' | 'PILOT_ORDER_CONFIRMED' | 'OWN_CARRIER_CONFIRMED' | 'ORDER_CANCELLED',
  order: any,
  user: { email: string | null; profile?: { displayName?: string | null; notificationEmail?: string | null } | null },
  values: Record<string, string> = {},
) {
  const recipients = recipientAddresses(user.email, user.profile?.notificationEmail);
  if (!recipients.length) return;
  const name = user.profile?.displayName || user.email?.split('@')[0] || 'there';
  const { subject, html } = await digitisationOrderMail(tx, kind, order, { name, ...values }, getFrontendUrl());
  await enqueueMail(tx, { kind: 'DIGITISATION', recipients, subject, html });
}

// Order lines beyond the service: shipping, import charges, insurance.
const EXTRA_SKUS = ['SHIPPING_PICKUP', 'SHIPPING_INBOUND', 'SHIPPING_RETURN', 'IMPORT_CHARGES', 'IMPORT_CHARGES_RETURN', 'IMPORT_BROKERAGE', 'IMPORT_BROKERAGE_RETURN', 'INSURANCE'];
const MIN_SESSION_SECONDS = 30 * 60 + 30;

function sessionExpiry(order: any, merchant: MerchantCode, now = Date.now()): number | undefined {
  const legs = [order.quote?.shipping?.inbound, order.quote?.shipping?.return].filter((leg: any) => leg?.expiresAt);
  const quoteEnd = legs.length ? Math.min(...legs.map((leg: any) => new Date(leg.expiresAt).getTime())) : null;
  const floor = Math.floor(now / 1000) + MIN_SESSION_SECONDS;
  if (merchant === 'APOLLON_CH') return floor;
  if (quoteEnd === null) return undefined;
  return Math.min(Math.max(Math.floor(quoteEnd / 1000), floor), Math.floor(now / 1000) + 23 * 3600);
}

// Before a later "Pay now": quotes that would expire during payment are
// made again for the same route and service. The customer pays what the
// order says; if the new price is higher, or the service changed, the
// order cannot be paid and must be placed again.
async function refreshOrderQuotes(prisma: Prisma, order: any) {
  const shipping = order.quote?.shipping;
  if (order.deliveryMethod !== 'DROP_OFF' || !shipping?.inbound) return order;
  const soon = Date.now() + 31 * 60_000;
  const legs = (['inbound', 'return'] as const).filter((leg) => shipping[leg] && new Date(shipping[leg].expiresAt).getTime() <= soon);
  if (!legs.length) return order;
  const lab = await prisma.digitisationLab.findUnique({ where: { code: order.labCode } });
  const soldIn = orderSellerMode(order);
  if (!soldIn) badInput('The payment mode of this order is unknown - please cancel it and order again. Nothing was charged.');
  const next = { ...shipping };
  for (const leg of legs) {
    const old = shipping[leg];
    const route = await prisma.digitisationRoute.findUnique({ where: { id: old.routeId } });
    if (!route?.enabled || !lab) badInput('Shipping for this order is paused - please cancel it and try again later. Nothing was charged.');
    const customer = leg === 'inbound' ? order.pickupAddress : order.returnAddress ?? order.pickupAddress;
    const media = (order.quote?.lines ?? []).map((line: any) => ({ sku: line.sku, quantity: line.quantity }));
    // In the order's payment mode, on the route's current set-up; the new
    // quote must match the old one exactly (account, service, currency,
    // parcel) - nothing is guessed or substituted.
    const result = await quoteRoute(prisma, { userId: order.userId, route: route as any, lab: lab as any, currency: order.currency, itemCount: Number(order.quote?.itemCount ?? 1), media, customer, declaredValueCents: order.declaredValueCents, mode: soldIn!, customsCase: leg === 'return' ? 'RETURN' : customsCaseFor(order.originalsChoice) });
    if (!result.quote) badInput(`${result.problem ?? 'Shipping could not be quoted again.'} Nothing was charged.`);
    const charged = (order.lines as any[]).find((line) => line.sku === (leg === 'inbound' ? 'SHIPPING_INBOUND' : 'SHIPPING_RETURN'))?.totalCents ?? old.amountCents;
    const row: any = await prisma.digitisationRateQuote.findUnique({ where: { id: result.quote!.id } });
    const sameService =
      row.mode === old.mode &&
      row.carrier === old.carrier &&
      row.service === old.service &&
      Boolean(old.carrierAccountId) &&
      row.carrierAccountId === old.carrierAccountId &&
      row.rawCurrency === old.rawCurrency &&
      sameParcel(row.parcel, old.parcel);
    const fx = await fxTable();
    if (!sameService || convertCents(row.rawCents, row.rawCurrency, order.currency, fx) > charged) {
      badInput('The shipping price has changed since you placed this order. Please cancel it and order again to see the new price. Nothing was charged.');
    }
    // The quote the label will be bought on; the customer still pays the order's price.
    if (!(await claimQuotes(prisma, [row.id]))) badInput('Shipping could not be quoted again - please try once more. Nothing was charged.');
    next[leg] = { ...routeSnapshot(row), amountCents: old.amountCents };
  }
  return prisma.digitisationOrder.update({ where: { id: order.id }, data: { quote: { ...order.quote, shipping: next } }, include: ORDER_INCLUDE });
}

async function createStripeSession(prisma: Prisma, order: any, email: string | null) {
  const frontendUrl = getFrontendUrl();
  const merchant = merchantOf(order.merchant);
  if (merchant.code === 'APOLLON_CH') {
    // Launch switch: a switched-off pilot takes no payment, not even for an
    // order created while it was on.
    if (!(await chPilotEnabled(prisma))) badInput('Orders from Switzerland are paused at the moment - nothing was charged.');
    // A test order is never paid with a live key (nor a live order with a
    // test key), and live orders only while their market is activated.
    const mode = apollonKeyMode();
    const soldIn = order.quote?.sellerMode ?? null;
    if (!mode) badInput('Payment is not available at the moment - nothing was charged.');
    if (soldIn && soldIn !== mode) badInput(`This order was placed as a ${soldIn === 'TEST' ? 'test' : 'live'} order and cannot be paid in ${mode === 'TEST' ? 'test' : 'live'} mode - nothing was charged.`);
    if (mode === 'LIVE' && !(await apollonActiveLiveMarkets(prisma)).includes(order.country)) badInput('Orders from this country are paused at the moment - nothing was charged.');
    const account = await verifyMerchantAccount('APOLLON_CH');
    if (account !== order.merchantAccountRef) badInput('This order belongs to another payment account - please contact support.');
  }
  // Every quoted leg of a drop-off order must be in the mode the order is
  // paid in (also on "Pay now"): live postage is never paid with test
  // money, nor a test label with live money.
  if (order.deliveryMethod === 'DROP_OFF') {
    const shipping = order.quote?.shipping ?? {};
    for (const leg of [shipping.inbound, shipping.return].filter(Boolean)) {
      if (legModeProblem(leg.mode, orderSellerMode(order))) badInput('This order cannot be paid: its shipping was quoted in another payment mode. Please cancel it and order again - nothing was charged.');
    }
  }
  const metadata = { userId: order.userId, type: 'digitisation', refId: order.id, orderNumber: order.number, merchant: merchant.code };
  const service = order.quote.serviceCents as number;
  const extras = (order.lines as any[]).filter((line) => EXTRA_SKUS.includes(line.sku));
  // The seller's key for the mode the order was sold in.
  return stripeForOrder(order).checkout.sessions.create({
    mode: 'payment',
    // A pilot session lives 30 minutes (Stripe's minimum), so switching the
    // pilot off closes the payment window quickly. A drop-off order's page
    // closes when its shipping quote expires: no payment on a stale price.
    expires_at: sessionExpiry(order, merchant.code),
    customer_email: email ?? undefined,
    line_items: [
      {
        price_data: {
          currency: order.currency.toLowerCase(),
          product_data: { name: `Digitisation ${order.number} (${order.quote.itemCount} item${order.quote.itemCount === 1 ? '' : 's'})` },
          unit_amount: service,
        },
        quantity: 1,
      },
      ...extras.map((line) => ({
        price_data: { currency: order.currency.toLowerCase(), product_data: { name: line.label }, unit_amount: line.totalCents },
        quantity: 1,
      })),
    ],
    success_url: `${frontendUrl}/library/digitise/orders/${order.number}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${frontendUrl}/library/digitise/orders/${order.number}?payment=cancelled`,
    metadata,
    payment_intent_data: {
      metadata,
      // Customers see the brand only.
      description: `${BRAND} digitisation ${order.number}`,
    },
  });
}

// Is this paid session one of ours, for this order, on this merchant's
// account? Wrong-merchant, foreign or mismatched sessions are refused before
// anything is recorded (logged as errors for the team).
export async function verifyDigitisationSession(
  prisma: PrismaClient,
  session: Stripe.Checkout.Session,
  receivedAs: MerchantCode,
  context: { eventAccount?: string | null } = {},
): Promise<{ ok: true; order: any } | { ok: false; reason: string }> {
  const orderId = session.metadata?.refId;
  if (session.metadata?.type !== 'digitisation' || !orderId) return { ok: false, reason: 'not a digitisation session' };
  const order = await prisma.digitisationOrder.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
  if (!order) return { ok: false, reason: `no order ${orderId}` };
  // The session must be in the mode its order was sold in.
  const key = receivedAs === 'LLC' ? null : merchantSecretKey(receivedAs);
  const soldIn = orderSellerMode(order);
  const check = checkDigitisationSession(session as any, order as any, receivedAs, {
    accountId: merchantAccountId(receivedAs),
    eventAccount: context.eventAccount ?? null,
    keyLive: receivedAs === 'LLC' ? null : soldIn ? soldIn === 'LIVE' : key ? keyIsLive(key) : null,
  });
  if (!check.ok) return check;
  return { ok: true, order };
}

// Called from the Stripe webhooks and from the success page, after
// verifyDigitisationSession. Idempotent: only the call that moves the order
// out of PENDING_PAYMENT records the event and queues the confirmation mail;
// a replayed event changes nothing.
export async function applyPaidDigitisationCheckout(
  prisma: PrismaClient,
  session: Stripe.Checkout.Session,
  payment: { id: string },
  receivedAs: MerchantCode = 'LLC',
  context: { eventAccount?: string | null } = {},
) {
  const verified = await verifyDigitisationSession(prisma, session, receivedAs, context);
  if (!verified.ok) {
    logger.error({ sessionId: session.id, receivedAs, reason: verified.reason }, 'Digitisation payment rejected');
    return;
  }
  const order = verified.order;
  const merchant = merchantOf(order.merchant);
  // The account and mode that took this payment.
  const stripe = () => stripeForOrder(order);
  const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
  const amountMatches = session.amount_total === order.totalCents && session.currency?.toUpperCase() === order.currency;

  // Launch switch off: a pilot payment that still arrives (a session opened
  // just before the switch) is given back in full, never kept.
  // So is a live payment for a market whose live activation was withdrawn.
  const pilotClosed =
    merchant.code === 'APOLLON_CH' &&
    order.status === 'PENDING_PAYMENT' &&
    (!(await chPilotEnabled(prisma)) || ((order.quote as any)?.sellerMode === 'LIVE' && !(await apollonLiveMarkets(prisma)).includes(order.country)));

  if (order.status === 'CANCELLED' || pilotClosed) {
    // Paid after the customer cancelled (an old payment tab), or while the
    // Swiss launch is switched off: give it back.
    if (paymentIntentId) {
      await stripe().refunds.create({ payment_intent: paymentIntentId }, { idempotencyKey: `digitisation-late-refund-${order.id}` });
    }
    await prisma.$transaction(async (tx: any) => {
      const moved = await tx.digitisationOrder.updateMany({
        where: { id: order.id, status: order.status },
        data: { status: 'REFUNDED', refundedAt: new Date(), ...(pilotClosed ? { cancelledAt: new Date() } : {}) },
      });
      if (moved.count === 0) return;
      if (order.checkoutOrderId) {
        await tx.checkoutOrder.update({ where: { id: order.checkoutOrderId }, data: { status: 'REFUNDED', refundedAt: new Date(), paymentId: payment.id, stripePaymentIntentId: paymentIntentId } });
      }
      await tx.orderEvent.create({
        data: {
          orderId: order.id,
          type: 'REFUNDED',
          message: pilotClosed
            ? 'Orders from Switzerland are paused, so your payment was refunded in full and the order was cancelled.'
            : 'A payment arrived after the order was cancelled and was refunded in full.',
          data: { sessionId: session.id },
        },
      });
    });
    return;
  }

  let moved = false;
  // With their own carrier there is no label to issue: the order waits for
  // the parcel straight away.
  const ownCarrier = order.deliveryMethod === 'OWN_CARRIER';
  const paidStatus = !amountMatches ? 'ON_HOLD' : ownCarrier ? 'AWAITING_PARCEL' : 'PAID';
  const labForMail = ownCarrier ? await prisma.digitisationLab.findUnique({ where: { code: order.labCode } }) : null;
  await prisma.$transaction(async (tx: any) => {
    const result = await tx.digitisationOrder.updateMany({
      where: { id: order.id, status: 'PENDING_PAYMENT' },
      data: { status: paidStatus, paidAt: new Date() },
    });
    if (result.count === 0) return;
    moved = true;
    if (order.checkoutOrderId) {
      await tx.checkoutOrder.update({
        where: { id: order.checkoutOrderId },
        data: { status: 'PAID', paymentId: payment.id, stripeCheckoutSessionId: session.id, stripePaymentIntentId: paymentIntentId },
      });
    }
    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        type: 'PAID',
        message: order.deliveryMethod === 'DROP_OFF'
          ? 'Payment received - thank you! Your prepaid shipping label follows shortly.'
          : ownCarrier
            ? 'Payment received - thank you! Please send your parcel to our studio with the carrier of your choice.'
            : 'Payment received - thank you! We are booking the courier pickup.',
        data: { sessionId: session.id, merchant: merchant.code },
      },
    });
    if (!amountMatches) {
      await tx.orderEvent.create({
        data: {
          orderId: order.id,
          type: 'ON_HOLD',
          customerVisible: false,
          message: `Paid amount ${session.amount_total} ${session.currency} does not match the order total ${order.totalCents} ${order.currency} - check before issuing the label.`,
        },
      });
    }
    if (ownCarrier && amountMatches) {
      await queueOrderMail(tx, 'OWN_CARRIER_CONFIRMED', { ...order, status: paidStatus }, order.user, { labAddress: labAddressLines(labForMail, order.number).join('\n') });
    } else {
      await queueOrderMail(tx, merchant.code === 'APOLLON_CH' ? 'PILOT_ORDER_CONFIRMED' : 'ORDER_CONFIRMED', { ...order, status: paidStatus }, order.user);
    }
  });
  if (!amountMatches || !moved || ownCarrier) return;
  // Buy the prepaid label right away (the job also runs every 2 minutes).
  // Orders placed before drop-off shipping keep their courier booking.
  if (order.deliveryMethod === 'DROP_OFF') kickDropOffLabels(prisma);
  else kickShippingBookings(prisma);
}

// The Swiss pilot's own Stripe webhook (/webhooks/stripe-apollon-ch),
// signed with Apollon's endpoint secret, never the shared one. Only
// digitisation sessions are accepted; everything else is ignored.
export async function handleDigitisationMerchantWebhook(
  prisma: PrismaClient,
  rawBody: Buffer,
  signature: string,
  merchantCode: MerchantCode = 'APOLLON_CH',
): Promise<'ok' | 'ignored' | 'rejected'> {
  // Active, test and live endpoint secrets: a late test payment is still
  // verified (and refunded) after the live key is installed.
  const secrets = merchantWebhookSecrets(merchantCode);
  if (!secrets.length) throw new Error(`No webhook secret configured for ${merchantCode}.`);
  let event: Stripe.Event | null = null;
  let failure: unknown = null;
  for (const secret of secrets) {
    try {
      event = stripeForMerchant(merchantCode).webhooks.constructEvent(rawBody, signature, secret);
      break;
    } catch (error) {
      failure = error;
    }
  }
  if (!event) throw failure;
  if (event.type !== 'checkout.session.completed') return 'ignored';
  const session = event.data.object as Stripe.Checkout.Session;
  if (session.metadata?.type !== 'digitisation') return 'ignored';
  if (session.payment_status !== 'paid') return 'ignored';
  const context = { eventAccount: (event as any).account ?? null };
  const verified = await verifyDigitisationSession(prisma, session, merchantCode, context);
  if (!verified.ok) {
    logger.error({ sessionId: session.id, eventId: event.id, merchant: merchantCode, reason: verified.reason }, 'Digitisation payment rejected');
    return 'rejected';
  }
  const { recordSucceededCheckoutPayment } = await import('./payments.js');
  const payment = await recordSucceededCheckoutPayment(prisma as any, session);
  await applyPaidDigitisationCheckout(prisma, session, payment, merchantCode, context);
  return 'ok';
}

export const digitisationOrderResolvers = {
  DigitisationOrder: {
    // Own carrier: where the customer sends the parcel (once paid).
    async sendTo(order: any, _: unknown, { prisma }: GraphQLContext) {
      if (order.deliveryMethod !== 'OWN_CARRIER' || ['PENDING_PAYMENT', 'CANCELLED', 'REFUNDED'].includes(order.status)) return null;
      const lab = await prisma.digitisationLab.findUnique({ where: { code: order.labCode } });
      return lab ? labAddressLines(lab, order.number) : null;
    },
  },
  Query: {
    // Public: the full checkout total for a basket and options (no order
    // is created). Signed-in or not, so the summary can show it early.
    async digitisationCheckout(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      const prepared = await prepareCheckout(prisma, input, user);
      return {
        available: prepared.problems.length === 0,
        problems: prepared.problems,
        seller: prepared.routed ? { ...sellerInfo(prepared.merchant, prepared.policies), mode: prepared.sellerMode } : null,
        priceVersionId: prepared.priceVersionId,
        currency: prepared.totals.currency,
        itemCount: prepared.quote.itemCount,
        lines: prepared.totals.lines,
        extraLines: prepared.totals.extraLines,
        serviceCents: prepared.totals.serviceCents,
        totalCents: prepared.totals.totalCents,
        shippingEstimated: prepared.totals.shippingEstimated,
        inboundShipping: prepared.shippingChoice.inbound,
        returnShipping: prepared.shippingChoice.ret,
        ownCrossBorder: prepared.ownCrossBorder,
        labelInboundAvailable: prepared.labelInboundAvailable,
        labelReturnAvailable: prepared.labelReturnAvailable,
        lab: prepared.lab ? { code: prepared.lab.code, name: prepared.lab.name, country: prepared.lab.country } : null,
        policies: prepared.policies,
        // Estimated import charges per cross-border leg, with who pays them.
        importCharges: prepared.importCharges,
        adminTrial: prepared.adminTrial,
        customsDeclaration: prepared.customsDeclaration,
      };
    },

    // The quoted transport of each leg for the entered addresses: the
    // route's carrier account and service, the packed parcel and the
    // declared value. Signed in only: each new quote creates an EasyPost
    // shipment (no label is bought).
    async digitisationShippingOptions(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const empty = (problems: string[], mode = 'TEST') => ({ inbound: [], returnOptions: [], problems, mode });
      const prepared = await prepareCheckout(prisma, { ...input, inboundRateId: null, returnRateId: null }, user);
      const blocking = prepared.problems.filter((problem) => !problem.startsWith('Get the price'));
      const quoteInbound = prepared.shippingChoice.inbound === 'LABEL';
      const quoteReturn = prepared.originals === 'RETURN' && prepared.shippingChoice.ret === 'LABEL';
      // Every leg on the customer's own carrier: nothing of ours to price.
      if (!quoteInbound && !quoteReturn && !blocking.length) return empty([], prepared.sellerMode ?? 'TEST');
      if (!prepared.lab || !prepared.routes.inbound || blocking.length) return empty(blocking.length ? blocking : ['Shipping is not available for your country yet.']);
      let sender: PostalAddress;
      let ret: PostalAddress | null = null;
      try {
        sender = validateAddress(input?.pickupAddress, 'Your address');
        if (prepared.originals === 'RETURN' && input?.returnAddress) ret = validateAddress(input.returnAddress, 'Return address');
      } catch (error) {
        if (error instanceof OrderInputError) return empty([error.message]);
        throw error;
      }
      if (sender.country !== prepared.quote.country) return empty(['Your address must be in the country you chose for the prices.']);
      if (ret && ret.country !== prepared.quote.country) return empty(['The return address must be in the same country.']);
      if (isCrossBorder(prepared.routes.inbound, prepared.lab) && prepared.declaredValueCents <= 0) return empty(['Enter the value of your recordings: it goes on the customs declaration.']);
      const recent = await prisma.digitisationRateQuote.count({ where: { userId: user.id, createdAt: { gt: new Date(Date.now() - 60 * 60_000) } } });
      if (recent > 300) return empty(['Too many price requests - please try again in an hour.']);
      const mode = prepared.sellerMode!;
      const base = { userId: user.id, lab: prepared.lab, currency: prepared.quote.currency, itemCount: prepared.quote.itemCount, media: prepared.media, declaredValueCents: prepared.declaredValueCents, mode, customsCase: customsCaseFor(prepared.originals) };
      try {
        const inbound = quoteInbound ? await quoteRoute(prisma, { ...base, route: prepared.routes.inbound, customer: sender }) : { quote: null, problem: null };
        const back = quoteReturn && prepared.routes.ret ? await quoteRoute(prisma, { ...base, route: prepared.routes.ret, customer: ret ?? sender, customsCase: 'RETURN' }) : null;
        const problems = [inbound.problem, back?.problem].filter((problem): problem is string => Boolean(problem));
        const present = (entry: any) => ({ ...entry, dropOffCarrier: entry.dropOff?.carrierName ?? null, dropOffUrl: entry.dropOff?.url ?? null });
        return { inbound: inbound.quote ? [present(inbound.quote)] : [], returnOptions: back?.quote ? [present(back.quote)] : [], problems, mode };
      } catch (error: any) {
        if (error instanceof ShippingUnavailableError || error instanceof ShippingInputError) {
          logger.warn({ error: error.message }, 'Shipping quote unavailable');
          return empty(['Shipping prices are not available at the moment. Please try again later or contact us.']);
        }
        logger.error({ error }, 'Shipping quote failed');
        return empty(['Shipping prices could not be loaded. Please try again in a moment.']);
      }
    },

    async myDigitisationOrders(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const orders = await prisma.digitisationOrder.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, include: ORDER_INCLUDE, take: 100 });
      return orders.map((order: any) => presentOrder(order, user));
    },

    async digitisationOrder(_: unknown, { number }: { number: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      return presentOrder(await loadOrder(prisma, number, user), user);
    },

    async adminDigitisationOrders(_: unknown, { status, limit = 100 }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const orders = await prisma.digitisationOrder.findMany({
        where: status ? { status } : undefined,
        orderBy: { createdAt: 'desc' },
        take: Math.min(Math.max(Math.trunc(limit) || 100, 1), 500),
        include: ORDER_INCLUDE,
      });
      return orders.map((order: any) => presentOrder(order, user!));
    },
  },

  Mutation: {
    async createDigitisationOrder(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      let pickupAddress: PostalAddress;
      let returnAddress: PostalAddress | null = null;
      let quotedReturn: PostalAddress | null = null;
      try {
        pickupAddress = validateAddress(input?.pickupAddress, 'Your address');
        if (String(input?.originals ?? 'RETURN') === 'RETURN') {
          quotedReturn = input?.returnAddress ? validateAddress(input.returnAddress, 'Return address') : null;
          returnAddress = quotedReturn ?? pickupAddress;
        }
      } catch (error) {
        if (error instanceof OrderInputError) return badInput(error.message);
        throw error;
      }
      if (pickupAddress.country !== String(input?.country ?? '').toUpperCase()) badInput('Your address must be in the country you chose for the prices.');
      if (returnAddress && returnAddress.country !== pickupAddress.country) badInput('The return address must be in the same country.');
      const prepared = await prepareCheckout(prisma, input, user, { sender: pickupAddress, ret: quotedReturn });
      if (prepared.problems.length) badInput(prepared.problems.join(' '));
      const lab = prepared.lab!;
      const merchant = prepared.merchant;
      const choice = prepared.shippingChoice;
      const deliveryMethod = DELIVERY_METHOD_FOR[choice.inbound];
      const returnMethod = choice.ret ? RETURN_METHOD_FOR[choice.ret] : null;
      if (choice.inbound === 'LABEL' && !prepared.quotes.inbound) badInput('Get the price for shipping to our studio first.');
      if (choice.ret === 'LABEL' && !prepared.quotes.ret) badInput('Get the price for the return of your originals first.');
      const [inboundRow, returnRow] = await Promise.all([
        prepared.quotes.inbound ? prisma.digitisationRateQuote.findUnique({ where: { id: prepared.quotes.inbound.id } }) : null,
        prepared.quotes.ret ? prisma.digitisationRateQuote.findUnique({ where: { id: prepared.quotes.ret.id } }) : null,
      ]);
      // Price, payment and label in one mode; every leg on a named account.
      for (const row of [inboundRow, returnRow].filter(Boolean) as any[]) {
        if (legModeProblem(row.mode, prepared.sellerMode)) badInput('The shipping price was made in another payment mode - please review the price again.');
        if (!row.carrierAccountId) badInput('Shipping could not be quoted on a named carrier account - please review the price again.');
      }
      // The pilot's Stripe key must belong to Apollon's own account; the
      // account id is written onto the order and never changes.
      let merchantAccountRef: string | null = null;
      if (prepared.pilot) {
        try {
          merchantAccountRef = await verifyMerchantAccount('APOLLON_CH');
        } catch (error: any) {
          logger.error({ error: error?.message }, 'Swiss pilot Stripe account check failed');
          badInput('Payment for Swiss orders is not available at the moment - nothing was charged.');
        }
      }

      const accepted = new Set<string>((input?.acceptedPolicyIds ?? []).map(String));
      const notAccepted = prepared.policies.filter((doc) => doc.required && !accepted.has(doc.id));
      if (notAccepted.length) badInput(`Please accept: ${notAccepted.map((doc) => doc.title).join(', ')}.`);
      const customerNotes = input?.customerNotes ? String(input.customerNotes).trim().slice(0, 2000) || null : null;

      const allLines = [...prepared.totals.lines, ...prepared.totals.extraLines];
      const account = await prisma.user.findUnique({ where: { id: user.id }, select: { email: true } });
      const order = await prisma.$transaction(async (tx: any) => {
        const quoteIds = [inboundRow?.id, returnRow?.id].filter((id): id is string => Boolean(id));
        if (quoteIds.length && !(await claimQuotes(tx, quoteIds))) {
          badInput('This shipping price was used for another order - please review the price again.');
        }
        const [{ nextval }] = await tx.$queryRaw`SELECT nextval('"DigitisationOrder_number_seq"')::int AS nextval`;
        const number = formatOrderNumber(new Date().getUTCFullYear(), Number(nextval));
        const checkout = await tx.checkoutOrder.create({
          data: {
            userId: user.id,
            status: 'PENDING',
            amount: prepared.totals.totalCents / 100,
            currency: prepared.totals.currency,
            items: {
              create: [{
                type: 'DIGITISATION',
                description: `Digitisation ${number}`,
                quantity: 1,
                unitAmount: prepared.totals.totalCents / 100,
                totalAmount: prepared.totals.totalCents / 100,
                metadata: { orderNumber: number },
              }],
            },
          },
        });
        return tx.digitisationOrder.create({
          data: {
            number,
            userId: user.id,
            labCode: lab.code,
            country: prepared.quote.country,
            currency: prepared.totals.currency,
            merchant: merchant.code,
            merchantAccountRef,
            deliveryMethod,
            returnMethod,
            originalsChoice: prepared.originals,
            pickupAddress,
            returnAddress: returnAddress ?? undefined,
            pickupDate: null,
            declaredValueCents: prepared.declaredValueCents,
            insured: input?.insured === true,
            priceVersionId: prepared.priceVersionId,
            quote: {
              ...prepared.quote,
              // The mode the order was sold in: it is only ever paid in that mode.
              sellerMode: prepared.sellerMode,
              serviceCents: prepared.totals.serviceCents,
              shippingEstimated: prepared.totals.shippingEstimated,
              shipping: {
                method: deliveryMethod,
                returnMethod,
                inbound: inboundRow ? routeSnapshot(inboundRow) : null,
                return: returnRow ? routeSnapshot(returnRow) : null,
                importCharges: prepared.importCharges,
              },
            },
            totalCents: prepared.totals.totalCents,
            acceptedPolicies: prepared.policies.filter((doc) => accepted.has(doc.id)).map(({ id, kind, version }) => ({ id, kind, version })),
            customerNotes,
            checkoutOrderId: checkout.id,
            lines: { create: allLines.map((line, position) => ({ position, sku: line.sku, label: line.label, quantity: line.quantity, unitCents: line.unitCents, totalCents: line.totalCents })) },
            events: {
              create: [{
                type: 'CREATED',
                message: `Order placed: ${prepared.quote.itemCount} item${prepared.quote.itemCount === 1 ? '' : 's'}. ${
                  prepared.quotes.inbound
                    ? `After payment you get a prepaid ${prepared.quotes.inbound.label} label to drop the parcel off.`
                    : 'After payment, send the parcel to our studio with the carrier of your choice; the address and the packing slip are on your order page.'
                }`,
                actorId: user.id,
                data: { merchant: merchant.code },
              }],
            },
          },
          include: { lines: true },
        });
      });

      try {
        const session = await createStripeSession(prisma, order, account?.email ?? null);
        await prisma.checkoutOrder.update({ where: { id: order.checkoutOrderId! }, data: { stripeCheckoutSessionId: session.id } });
        return { number: order.number, checkoutUrl: session.url };
      } catch (error) {
        logger.error({ error, order: order.number }, 'Stripe session for digitisation order failed');
        return { number: order.number, checkoutUrl: null };
      }
    },

    // "Pay now" on an unpaid order (the first payment page was closed).
    async payDigitisationOrder(_: unknown, { number }: { number: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const order = await loadOrder(prisma, number, user);
      if (order.userId !== user.id) badInput('Only the customer can pay this order.');
      if (order.status !== 'PENDING_PAYMENT') badInput('This order is already paid or closed.');
      const fresh = await refreshOrderQuotes(prisma, order);
      const session = await createStripeSession(prisma, fresh, order.user?.email ?? null);
      if (order.checkoutOrderId) await prisma.checkoutOrder.update({ where: { id: order.checkoutOrderId }, data: { stripeCheckoutSessionId: session.id } });
      return { number: order.number, checkoutUrl: session.url };
    },

    // The success page confirms the payment directly with Stripe, so the
    // order shows as paid even before the webhook arrives.
    async reconcileDigitisationPayment(_: unknown, { sessionId }: { sessionId: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) badInput('Invalid Checkout Session.');
      // Ask the account of the order this session was created for (the
      // order's merchant never changes); unknown sessions default to the LLC.
      const local = await prisma.checkoutOrder.findFirst({ where: { stripeCheckoutSessionId: sessionId }, select: { digitisationOrder: { select: { merchant: true, quote: true } } } });
      const merchantCode = merchantOf(local?.digitisationOrder?.merchant).code;
      const session = await stripeForOrder(local?.digitisationOrder ?? {}).checkout.sessions.retrieve(sessionId);
      if (session.metadata?.type !== 'digitisation' || session.metadata?.userId !== user.id || !session.metadata?.refId) {
        throw new GraphQLError('This payment could not be verified.', { extensions: { code: 'FORBIDDEN' } });
      }
      if (session.payment_status === 'paid') {
        const verified = await verifyDigitisationSession(prisma as any, session, merchantCode);
        if (!verified.ok) {
          logger.error({ sessionId, merchant: merchantCode, reason: verified.reason }, 'Digitisation payment rejected (reconcile)');
          throw new GraphQLError('This payment could not be verified.', { extensions: { code: 'FORBIDDEN' } });
        }
        const { recordSucceededCheckoutPayment } = await import('./payments.js');
        const payment = await recordSucceededCheckoutPayment(prisma as any, session);
        await applyPaidDigitisationCheckout(prisma as any, session, payment, merchantCode);
      }
      const order = await prisma.digitisationOrder.findUnique({ where: { id: session.metadata.refId }, include: ORDER_INCLUDE });
      if (!order) notFound();
      return presentOrder(order, user);
    },

    // ADMIN: try the label again (after a failure or hold). For a drop-off
    // order held because the carrier price went up, approvedCostCents (in
    // the carrier's currency) accepts the new price: the lab pays the
    // difference, the customer is never charged more.
    async retryDigitisationShipping(_: unknown, { number, approvedCostCents }: { number: string; approvedCostCents?: number | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      const dropOff = order.deliveryMethod === 'DROP_OFF';
      // Own carrier: no label - releasing the hold lets the order wait for the parcel.
      if (order.deliveryMethod === 'OWN_CARRIER') {
        if (order.status !== 'ON_HOLD' || !order.paidAt) badInput('This order has no label of ours - the customer sends the parcel themselves.');
        if (approvedCostCents != null) badInput('There is no carrier price to approve - the customer sends the parcel themselves.');
        await prisma.$transaction(async (tx: any) => {
          const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: 'ON_HOLD' }, data: { status: 'AWAITING_PARCEL' } });
          if (!moved.count) badInput('The order changed meanwhile - please reload.');
          await tx.orderEvent.create({ data: { orderId: order.id, type: 'HOLD_RELEASED', actorId: user!.id, message: 'Please send your parcel to our studio - the address is on this page.' } });
        });
        return presentOrder(await loadOrder(prisma, number, user!), user!);
      }
      if (!['PAID', 'ON_HOLD'].includes(order.status) || !order.paidAt) badInput(dropOff ? 'Only a paid order without a label can be retried.' : 'Only a paid order without a booked pickup can be booked again.');
      if (approvedCostCents != null && (!dropOff || !Number.isInteger(approvedCostCents) || approvedCostCents <= 0)) badInput('An approved cost is a positive amount in cents, for drop-off orders.');
      await prisma.$transaction(async (tx: any) => {
        if (approvedCostCents) await tx.digitisationShipment.updateMany({ where: { orderId: order.id, direction: 'INBOUND', status: 'CREATED' }, data: { approvedCostCents } });
        await tx.digitisationOrder.update({ where: { id: order.id }, data: { status: 'PAID', shippingAttempts: 0, shippingRetryAt: null, shippingError: null } });
        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            type: 'SHIPPING_RETRY',
            customerVisible: false,
            actorId: user!.id,
            message: dropOff ? `Label purchase restarted by an admin${approvedCostCents ? ` (approved carrier cost up to ${approvedCostCents} cents, paid by the lab)` : ''}.` : 'Pickup booking restarted by an admin.',
          },
        });
      });
      if (dropOff) await runDropOffLabels(prisma);
      else await runShippingBookings(prisma);
      return presentOrder(await loadOrder(prisma, number, user!), user!);
    },

    async buyDigitisationReturnLabel(_: unknown, { number, approvedCostCents }: { number: string; approvedCostCents?: number | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      const lab = await prisma.digitisationLab.findUnique({ where: { code: order.labCode } });
      if (!lab) badInput('The lab of this order no longer exists.');
      try {
        if (order.deliveryMethod === 'DROP_OFF' || order.deliveryMethod === 'OWN_CARRIER') await issueReturnLabel(prisma, order, lab as any, user!.id, { approvedCostCents: approvedCostCents ?? null });
        else await buyReturnLabel(prisma, order, lab, user!.id);
      } catch (error: any) {
        if (error instanceof ShippingInputError || error instanceof ShippingUnavailableError) badInput(error.message);
        if (error instanceof LabelTermsError) badInput(`${error.message} Nothing was bought. To accept the new price (paid by the lab), try again with an approved cost.`);
        logger.error({ error, order: order.number }, 'Return label purchase failed');
        badInput(`The return label could not be bought: ${error?.message ?? 'unknown error'}`);
      }
      return presentOrder(await loadOrder(prisma, number, user!), user!);
    },

    // Own carrier: the customer tells us their parcel is on its way (both
    // fields optional - tracking is a courtesy, user decision 2026-12-20).
    async reportDigitisationShipment(_: unknown, { number, carrier, trackingNumber }: { number: string; carrier?: string | null; trackingNumber?: string | null }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const order = await loadOrder(prisma, number, user);
      if (order.userId !== user.id) notFound();
      if (order.deliveryMethod !== 'OWN_CARRIER') badInput('This order travels on our prepaid label.');
      if (!['AWAITING_PARCEL', 'IN_TRANSIT'].includes(order.status)) badInput('Your parcel has already arrived.');
      const clean = (value: unknown, max: number) => (value == null ? '' : String(value).replace(/\s+/g, ' ').trim().slice(0, max));
      const shipment = { carrier: clean(carrier, 60) || null, trackingNumber: clean(trackingNumber, 60) || null, shippedAt: new Date().toISOString() };
      await prisma.$transaction(async (tx: any) => {
        const moved = await tx.digitisationOrder.updateMany({
          where: { id: order.id, status: { in: ['AWAITING_PARCEL', 'IN_TRANSIT'] } },
          data: { status: 'IN_TRANSIT', ownShipment: shipment },
        });
        if (!moved.count) badInput('The order changed meanwhile - please reload.');
        const what = [shipment.carrier, shipment.trackingNumber ? `tracking ${shipment.trackingNumber}` : null].filter(Boolean).join(', ');
        await tx.orderEvent.create({ data: { orderId: order.id, type: 'IN_TRANSIT', actorId: user.id, message: `You sent your parcel${what ? ` (${what})` : ''}. We let you know when it arrives.` } });
      });
      return presentOrder(await loadOrder(prisma, number, user), user);
    },

    // Originals back with the customer's own carrier: their prepaid label
    // (a PDF or photo, uploaded like a support attachment), with the carrier
    // and tracking number when known. Replacing it is allowed until the lab
    // has handed the parcel over.
    async uploadDigitisationReturnLabel(_: unknown, { number, file, carrier, trackingNumber }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const order = await loadOrder(prisma, number, user);
      if (order.userId !== user.id) notFound();
      if (order.returnMethod !== 'OWN_LABEL') badInput('Your originals come back on our prepaid label - there is nothing to upload.');
      if (['COMPLETED', 'CANCELLED', 'REFUNDED', 'PENDING_PAYMENT'].includes(order.status)) badInput('A return label cannot be added to this order now.');
      const { storeAttachments } = await import('./support.js');
      const [stored] = await storeAttachments(prisma as any, [file], user.id);
      if (!stored) badInput('Choose the label file (PDF or photo).');
      const clean = (value: unknown, max: number) => (value == null ? '' : String(value).replace(/\s+/g, ' ').trim().slice(0, max));
      const label = { ...stored, carrier: clean(carrier, 60) || null, trackingNumber: clean(trackingNumber, 60) || null, uploadedAt: new Date().toISOString() };
      await prisma.$transaction(async (tx: any) => {
        await tx.digitisationOrder.update({ where: { id: order.id }, data: { returnLabel: label } });
        await tx.orderEvent.create({
          data: { orderId: order.id, type: 'RETURN_LABEL_RECEIVED', actorId: user.id, message: `Thank you - we have your return label${label.carrier ? ` (${label.carrier})` : ''}. We hand your originals to your carrier when the files are ready.` },
        });
      });
      return presentOrder(await loadOrder(prisma, number, user), user);
    },

    async cancelDigitisationOrder(_: unknown, { number, reason }: { number: string; reason?: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const order = await loadOrder(prisma, number, user);
      const isAdmin = user.role === 'ADMIN';
      if (!customerCanCancel(order.status) && !(isAdmin && order.status === 'ON_HOLD')) {
        badInput(order.deliveryMethod === 'OWN_CARRIER'
          ? 'Your parcel is on its way - please contact us through support to change this order.'
          : 'Your shipping label has been issued - please contact us through support to change this order.');
      }
      const note = reason ? String(reason).trim().slice(0, 500) : '';

      if (order.status === 'PENDING_PAYMENT') {
        const checkout = order.checkoutOrderId ? await prisma.checkoutOrder.findUnique({ where: { id: order.checkoutOrderId } }) : null;
        if (checkout?.stripeCheckoutSessionId) {
          await stripeForOrder(order).checkout.sessions.expire(checkout.stripeCheckoutSessionId).catch(() => undefined);
        }
        await prisma.$transaction(async (tx: any) => {
          const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: 'PENDING_PAYMENT' }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
          if (moved.count === 0) badInput('The order changed meanwhile - please reload.');
          if (order.checkoutOrderId) await tx.checkoutOrder.update({ where: { id: order.checkoutOrderId }, data: { status: 'CANCELLED', cancellationReason: note || null } });
          await tx.orderEvent.create({ data: { orderId: order.id, type: 'CANCELLED', message: 'Order cancelled before payment.', actorId: user.id, data: note ? { reason: note } : undefined } });
        });
      } else {
        // Paid (or on hold): full refund through Stripe.
        const checkout = order.checkoutOrderId ? await prisma.checkoutOrder.findUnique({ where: { id: order.checkoutOrderId } }) : null;
        if (!checkout?.stripePaymentIntentId) {
          throw new GraphQLError('This payment cannot be refunded automatically - please contact support.', { extensions: { code: 'CONFLICT' } });
        }
        // Always on the account and in the mode that took the payment.
        await stripeForOrder(order).refunds.create(
          { payment_intent: checkout.stripePaymentIntentId },
          { idempotencyKey: `digitisation-refund-${order.id}` },
        );
        await prisma.$transaction(async (tx: any) => {
          const moved = await tx.digitisationOrder.updateMany({
            where: { id: order.id, status: { in: ['PAID', 'AWAITING_PARCEL', 'ON_HOLD'] } },
            data: { status: 'REFUNDED', cancelledAt: new Date(), refundedAt: new Date() },
          });
          if (moved.count === 0) return;
          await tx.checkoutOrder.update({ where: { id: checkout.id }, data: { status: 'REFUNDED', refundedAt: new Date(), cancellationReason: note || null } });
          await tx.orderEvent.create({
            data: { orderId: order.id, type: 'REFUNDED', message: 'Order cancelled - the full amount is refunded to your card.', actorId: user.id, data: note ? { reason: note } : undefined },
          });
          await queueOrderMail(tx, 'ORDER_CANCELLED', { ...order, status: 'REFUNDED' }, order.user);
        });
      }
      return presentOrder(await loadOrder(prisma, number, user), user);
    },
  },
};
