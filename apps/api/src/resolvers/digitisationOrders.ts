import Stripe from 'stripe';
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '@my-music-coach/database';
import { requireAuth, requireRole } from '../middleware/auth.js';
import type { GraphQLContext } from '../types.js';
import { QuoteError, computeQuote } from '../lib/digitisationPricing.js';
import { routeToLab } from '../lib/digitisationLabs.js';
import { POLICY_KINDS, currentPolicy } from '../lib/policyDocuments.js';
import {
  ORIGINALS_CHOICES,
  OrderInputError,
  STATUS_LABELS,
  checkoutTotals,
  customerCanCancel,
  formatOrderNumber,
  pickupDates,
  validateAddress,
  type OrderStatus,
  type OriginalsChoice,
} from '../lib/digitisationOrders.js';
import { digitisationOrderMail } from '../lib/digitisationMail.js';
import { SHIPMENT_STATUS_LABELS, ShippingInputError, rateLabel } from '../lib/digitisationShipping.js';
import {
  ShippingUnavailableError,
  buyReturnLabel,
  chosenRates,
  kickShippingBookings,
  quoteHash,
  quoteShipping,
  rateSnapshot,
  runShippingBookings,
} from '../lib/digitisationShippingService.js';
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
  merchantOf,
  merchantSecretKey,
  merchantStripeProvider,
  merchantWebhookSecret,
  pilotShipping,
  sellerInfo,
  stripeForMerchant,
  verifyMerchantAccount,
  type Merchant,
  type MerchantCode,
} from '../lib/digitisationMerchants.js';
import { createPilotInboundLabel, labelPath } from '../lib/swissPostPilot.js';
import { linkToken } from '../lib/signedLinks.js';
import { getFrontendUrl } from './payments.js';
import { logger } from '../utils/logger.js';

// Digitisation orders (docs/plans/digitisation-service.md, slice 3): the
// checkout preview, order creation with a Stripe Checkout Session, payment
// (webhook or success-page reconcile), cancellation with full refund before
// the pickup is booked, and the customer's order pages. Every step writes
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
// the lab, shipping, insurance, pickup dates and the documents to accept.
// `problems` lists why an order cannot be placed right now.
// With `addresses`, the chosen courier rates must have been quoted for
// exactly these addresses and items (createDigitisationOrder).
async function prepareCheckout(prisma: Prisma, input: any, user: GraphQLContext['user'], addresses?: { pickup: PostalAddress; ret: PostalAddress | null }) {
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
  // Who sells this order. Swiss orders go to Apollon Care AG while the
  // pilot switch is on and are refused while it is off - for admins too,
  // so a switched-off pilot can never take a payment.
  const routing = merchantForNewOrder(quote.country, quote.currency, await chPilotEnabled(prisma));
  const merchant = routing.merchant ?? MERCHANTS.APOLLON_CH;
  const pilot = merchant.code === 'APOLLON_CH';
  if (routing.problem) problems.push(routing.problem);
  else if (!pilot && !(await digitisationEnabled(prisma)) && !isAdmin) problems.push('The digitisation service is not open yet.');
  if (pilot && routing.merchant && (!merchantSecretKey('APOLLON_CH') || !merchantAccountId('APOLLON_CH'))) {
    problems.push('Payment for Swiss orders is not available at the moment.');
  }
  if (quote.unavailable.length) problems.push(`Not available at the moment: ${quote.unavailable.join(', ')}.`);

  const originals = String(input?.originals ?? 'RETURN') as OriginalsChoice;
  if (!ORIGINALS_CHOICES.includes(originals)) badInput('Choose what happens to your originals.');

  const labs = await prisma.digitisationLab.findMany();
  const lab = routeToLab(labs, quote.country);
  if (!lab) problems.push('We cannot collect from your country at the moment.');

  const media = quote.lines.map((line) => ({ sku: line.sku, quantity: line.quantity }));
  // Swiss pilot: Swiss Post drop-off with a prepaid label at the pilot's
  // fixed prices; no courier rates. Everyone else: EasyPost as before.
  const swissPost = pilot ? await pilotShipping(prisma) : null;
  const rates = swissPost
    ? { inbound: null, ret: null, problem: null }
    : lab
    ? await chosenRates(prisma, {
        userId: user?.id ?? null,
        inboundRateId: input?.inboundRateId ?? null,
        returnRateId: input?.returnRateId ?? null,
        labCode: lab.code,
        currency: quote.currency,
        hash: addresses
          ? quoteHash({ lab, media, pickupAddress: addresses.pickup, returnAddress: addresses.ret, originals, currency: quote.currency })
          : null,
        wantReturn: originals === 'RETURN',
      })
    : { inbound: null, ret: null, problem: null };
  if (rates.problem) problems.push(rates.problem);

  let totals;
  try {
    totals = checkoutTotals(quote, {
      labCountry: lab?.country ?? 'CH',
      originals,
      declaredValueCents: Math.trunc(Number(input?.declaredValueCents ?? 0)),
      insured: input?.insured === true,
      rules: list.rules,
      shipping: swissPost
        ? {
            inbound: { amountCents: swissPost.inboundCents, label: `Swiss Post ${swissPost.inboundService}, prepaid label - drop off at a post office` },
            ret: originals === 'RETURN' ? { amountCents: swissPost.returnCents, label: `Swiss Post ${swissPost.returnService}, tracked` } : null,
            dropOff: true,
          }
        : {
            inbound: rates.inbound ? { amountCents: rates.inbound.amountCents, label: rateLabel(rates.inbound.carrier, rates.inbound.service) } : null,
            ret: rates.ret ? { amountCents: rates.ret.amountCents, label: rateLabel(rates.ret.carrier, rates.ret.service) } : null,
          },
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
    rates,
    merchant,
    pilot,
    // false: nobody sells to this country right now (Swiss pilot off).
    routed: Boolean(routing.merchant),
    bufferPercent: list.rules.shippingBufferPercent,
    priceVersionId: list.version.id,
    policies,
    // Drop-off needs no pickup day.
    pickupDates: lab && !pilot ? pickupDates(lab) : [],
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
    seller: sellerInfo(merchant, accepted),
    deliveryMethod: order.deliveryMethod ?? 'COURIER_PICKUP',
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
        // The customer prints the pickup label; return labels stay with the lab.
        // Swiss Post labels are PDFs in our store, behind a signed link.
        labelUrl:
          isAdmin || shipment.direction === 'INBOUND'
            ? shipment.provider === 'SWISS_POST'
              ? shipment.labelSha256
                ? labelPath(shipment.id)
                : null
              : shipment.labelUrl
            : null,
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
  kind: 'ORDER_CONFIRMED' | 'PILOT_ORDER_CONFIRMED' | 'ORDER_CANCELLED',
  order: any,
  user: { email: string | null; profile?: { displayName?: string | null; notificationEmail?: string | null } | null },
) {
  const recipients = recipientAddresses(user.email, user.profile?.notificationEmail);
  if (!recipients.length) return;
  const name = user.profile?.displayName || user.email?.split('@')[0] || 'there';
  const { subject, html } = await digitisationOrderMail(tx, kind, order, { name }, getFrontendUrl());
  await enqueueMail(tx, { kind: 'DIGITISATION', recipients, subject, html });
}

async function createStripeSession(prisma: Prisma, order: any, email: string | null) {
  const frontendUrl = getFrontendUrl();
  const merchant = merchantOf(order.merchant);
  if (merchant.code === 'APOLLON_CH') {
    // Launch switch: a switched-off pilot takes no payment, not even for an
    // order created while it was on.
    if (!(await chPilotEnabled(prisma))) badInput('Orders from Switzerland are paused at the moment - nothing was charged.');
    const account = await verifyMerchantAccount('APOLLON_CH');
    if (account !== order.merchantAccountRef) badInput('This order belongs to another payment account - please contact support.');
  }
  const metadata = { userId: order.userId, type: 'digitisation', refId: order.id, orderNumber: order.number, merchant: merchant.code };
  const service = order.quote.serviceCents as number;
  const extras = (order.lines as any[]).filter((line) => ['SHIPPING_PICKUP', 'SHIPPING_RETURN', 'INSURANCE'].includes(line.sku));
  return stripeForMerchant(merchant.code).checkout.sessions.create({
    mode: 'payment',
    // A pilot session lives 30 minutes (Stripe's minimum), so switching the
    // pilot off closes the payment window quickly.
    ...(merchant.code === 'APOLLON_CH' ? { expires_at: Math.floor(Date.now() / 1000) + 30 * 60 + 30 } : {}),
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
      description: merchant.code === 'APOLLON_CH' ? `Apollon Care AG - digitisation ${order.number} (mymusic.coach)` : `mymusic.coach digitisation ${order.number}`,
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
  const key = receivedAs === 'LLC' ? null : merchantSecretKey(receivedAs);
  const check = checkDigitisationSession(session as any, order as any, receivedAs, {
    accountId: merchantAccountId(receivedAs),
    eventAccount: context.eventAccount ?? null,
    keyLive: key ? keyIsLive(key) : null,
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
  const stripe = () => stripeForMerchant(merchant.code);
  const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
  const amountMatches = session.amount_total === order.totalCents && session.currency?.toUpperCase() === order.currency;

  // Launch switch off: a pilot payment that still arrives (a session opened
  // just before the switch) is given back in full, never kept.
  const pilotClosed = merchant.code === 'APOLLON_CH' && order.status === 'PENDING_PAYMENT' && !(await chPilotEnabled(prisma));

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
  await prisma.$transaction(async (tx: any) => {
    const result = await tx.digitisationOrder.updateMany({
      where: { id: order.id, status: 'PENDING_PAYMENT' },
      data: { status: amountMatches ? 'PAID' : 'ON_HOLD', paidAt: new Date() },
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
        message: merchant.code === 'APOLLON_CH'
          ? 'Payment received - thank you! Your prepaid Swiss Post label follows shortly.'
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
          message: `Paid amount ${session.amount_total} ${session.currency} does not match the order total ${order.totalCents} ${order.currency} - check before booking the pickup.`,
        },
      });
    }
    await queueOrderMail(tx, merchant.code === 'APOLLON_CH' ? 'PILOT_ORDER_CONFIRMED' : 'ORDER_CONFIRMED', { ...order, status: amountMatches ? 'PAID' : 'ON_HOLD' }, order.user);
  });
  if (!amountMatches || !moved) return;
  if (order.deliveryMethod === 'SWISS_POST_DROPOFF') {
    // Label from the Swiss Post API when connected; otherwise the lab
    // attaches it by hand. Never a courier pickup.
    await createPilotInboundLabel(prisma, order.id).catch((error) => logger.error({ error, order: order.number }, 'Swiss Post label step failed'));
  } else {
    // Book the label and the courier right away (the job also runs every 2 minutes).
    kickShippingBookings(prisma);
  }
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
  const secret = merchantWebhookSecret(merchantCode);
  if (!secret) throw new Error(`No webhook secret configured for ${merchantCode}.`);
  const event = stripeForMerchant(merchantCode).webhooks.constructEvent(rawBody, signature, secret);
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
  Query: {
    // Public: the full checkout total for a basket and options (no order
    // is created). Signed-in or not, so the summary can show it early.
    async digitisationCheckout(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      const prepared = await prepareCheckout(prisma, input, user);
      return {
        available: prepared.problems.length === 0,
        problems: prepared.problems,
        seller: prepared.routed ? sellerInfo(prepared.merchant, prepared.policies) : null,
        priceVersionId: prepared.priceVersionId,
        currency: prepared.totals.currency,
        itemCount: prepared.quote.itemCount,
        lines: prepared.totals.lines,
        extraLines: prepared.totals.extraLines,
        serviceCents: prepared.totals.serviceCents,
        totalCents: prepared.totals.totalCents,
        shippingEstimated: prepared.totals.shippingEstimated,
        lab: prepared.lab ? { code: prepared.lab.code, name: prepared.lab.name, country: prepared.lab.country } : null,
        pickupDates: prepared.pickupDates,
        policies: prepared.policies,
      };
    },

    // Live courier rates for the entered addresses. Signed in only: each
    // call creates EasyPost shipments.
    async digitisationShippingOptions(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const empty = (problems: string[], mode = 'TEST') => ({ inbound: [], returnOptions: [], problems, mode });
      const prepared = await prepareCheckout(prisma, { ...input, inboundRateId: null, returnRateId: null }, user);
      if (!prepared.lab) return empty(prepared.problems);
      let pickup: PostalAddress;
      let ret: PostalAddress | null = null;
      try {
        pickup = validateAddress(input?.pickupAddress, 'Pickup address');
        if (prepared.originals === 'RETURN' && input?.returnAddress) ret = validateAddress(input.returnAddress, 'Return address');
      } catch (error) {
        if (error instanceof OrderInputError) return empty([error.message]);
        throw error;
      }
      if (pickup.country !== prepared.quote.country) return empty(['The pickup address must be in the country you chose for the prices.']);
      const recent = await prisma.digitisationRateQuote.count({ where: { userId: user.id, createdAt: { gt: new Date(Date.now() - 60 * 60_000) } } });
      if (recent > 300) return empty(['Too many price requests - please try again in an hour.']);
      try {
        return await quoteShipping(prisma, {
          userId: user.id,
          lab: prepared.lab as any,
          currency: prepared.quote.currency,
          itemCount: prepared.quote.itemCount,
          media: prepared.media,
          originals: prepared.originals,
          pickupAddress: pickup,
          returnAddress: ret,
          declaredValueCents: input?.insured ? Math.trunc(Number(input?.declaredValueCents ?? 0)) : 0,
          bufferPercent: prepared.bufferPercent,
        });
      } catch (error: any) {
        if (error instanceof ShippingUnavailableError || error instanceof ShippingInputError) {
          logger.warn({ error: error.message }, 'Courier rates unavailable');
          return empty(['Courier prices are not available at the moment. Please try again later or contact us.']);
        }
        logger.error({ error }, 'Courier rates failed');
        return empty(['Courier prices could not be loaded. Please try again in a moment.']);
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
        pickupAddress = validateAddress(input?.pickupAddress, 'Pickup address');
        if (String(input?.originals ?? 'RETURN') === 'RETURN') {
          quotedReturn = input?.returnAddress ? validateAddress(input.returnAddress, 'Return address') : null;
          returnAddress = quotedReturn ?? pickupAddress;
        }
      } catch (error) {
        if (error instanceof OrderInputError) return badInput(error.message);
        throw error;
      }
      const prepared = await prepareCheckout(prisma, input, user, { pickup: pickupAddress, ret: quotedReturn });
      if (prepared.problems.length) badInput(prepared.problems.join(' '));
      const lab = prepared.lab!;
      const merchant = prepared.merchant;
      if (!prepared.pilot) {
        if (!prepared.rates.inbound) badInput('Choose a courier for the pickup.');
        if (prepared.originals === 'RETURN' && !prepared.rates.ret) badInput('Choose a courier for the return of your originals.');
      }
      if (pickupAddress.country !== prepared.quote.country) badInput('The pickup address must be in the country you chose for the prices.');
      if (returnAddress && returnAddress.country !== prepared.quote.country) badInput('The return address must be in the same country as the pickup.');
      // Drop-off (Swiss pilot) has no pickup day: the order date is kept.
      const pickupDate = prepared.pilot ? new Date().toISOString().slice(0, 10) : String(input?.pickupDate ?? '');
      if (!prepared.pilot && !prepared.pickupDates.includes(pickupDate)) badInput('Choose one of the offered pickup days.');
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
            deliveryMethod: merchant.deliveryMethod,
            originalsChoice: prepared.originals,
            pickupAddress,
            returnAddress: returnAddress ?? undefined,
            pickupDate,
            declaredValueCents: Math.trunc(Number(input?.declaredValueCents ?? 0)),
            insured: input?.insured === true,
            priceVersionId: prepared.priceVersionId,
            quote: {
              ...prepared.quote,
              serviceCents: prepared.totals.serviceCents,
              shippingEstimated: prepared.totals.shippingEstimated,
              shipping: prepared.pilot
                ? { provider: 'SWISS_POST', dropOff: true, inbound: prepared.totals.extraLines.find((line) => line.sku === 'SHIPPING_PICKUP') ?? null, return: prepared.totals.extraLines.find((line) => line.sku === 'SHIPPING_RETURN') ?? null }
                : { inbound: rateSnapshot(prepared.rates.inbound), return: prepared.rates.ret ? rateSnapshot(prepared.rates.ret) : null },
            },
            totalCents: prepared.totals.totalCents,
            acceptedPolicies: prepared.policies.filter((doc) => accepted.has(doc.id)).map(({ id, kind, version }) => ({ id, kind, version })),
            customerNotes,
            checkoutOrderId: checkout.id,
            lines: { create: allLines.map((line, position) => ({ position, sku: line.sku, label: line.label, quantity: line.quantity, unitCents: line.unitCents, totalCents: line.totalCents })) },
            events: {
              create: [{
                type: 'CREATED',
                message: prepared.pilot
                  ? `Order placed with ${merchant.legalName}: ${prepared.quote.itemCount} item${prepared.quote.itemCount === 1 ? '' : 's'}, sent with a prepaid Swiss Post label.`
                  : `Order placed: ${prepared.quote.itemCount} item${prepared.quote.itemCount === 1 ? '' : 's'}, pickup on ${new Date(`${pickupDate}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}.`,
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
      const session = await createStripeSession(prisma, order, order.user?.email ?? null);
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
      const local = await prisma.checkoutOrder.findFirst({ where: { stripeCheckoutSessionId: sessionId }, select: { digitisationOrder: { select: { merchant: true } } } });
      const merchantCode = merchantOf(local?.digitisationOrder?.merchant).code;
      const session = await stripeForMerchant(merchantCode).checkout.sessions.retrieve(sessionId);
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

    async retryDigitisationShipping(_: unknown, { number }: { number: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      if (order.deliveryMethod !== 'COURIER_PICKUP') badInput('Swiss pilot orders have no courier pickup - attach the Swiss Post label instead.');
      if (!['PAID', 'ON_HOLD'].includes(order.status) || !order.paidAt) badInput('Only a paid order without a booked pickup can be booked again.');
      await prisma.$transaction(async (tx: any) => {
        await tx.digitisationOrder.update({ where: { id: order.id }, data: { status: 'PAID', shippingAttempts: 0, shippingRetryAt: null, shippingError: null } });
        await tx.orderEvent.create({ data: { orderId: order.id, type: 'SHIPPING_RETRY', customerVisible: false, actorId: user!.id, message: 'Pickup booking restarted by an admin.' } });
      });
      await runShippingBookings(prisma);
      return presentOrder(await loadOrder(prisma, number, user!), user!);
    },

    async buyDigitisationReturnLabel(_: unknown, { number }: { number: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      const lab = await prisma.digitisationLab.findUnique({ where: { code: order.labCode } });
      if (!lab) badInput('The lab of this order no longer exists.');
      try {
        await buyReturnLabel(prisma, order, lab, user!.id);
      } catch (error: any) {
        if (error instanceof ShippingInputError || error instanceof ShippingUnavailableError) badInput(error.message);
        logger.error({ error, order: order.number }, 'Return label purchase failed');
        badInput(`The return label could not be bought: ${error?.message ?? 'unknown error'}`);
      }
      return presentOrder(await loadOrder(prisma, number, user!), user!);
    },

    async cancelDigitisationOrder(_: unknown, { number, reason }: { number: string; reason?: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const order = await loadOrder(prisma, number, user);
      const isAdmin = user.role === 'ADMIN';
      if (!customerCanCancel(order.status) && !(isAdmin && order.status === 'ON_HOLD')) {
        badInput('The courier is already booked - please contact us through support to change this order.');
      }
      const note = reason ? String(reason).trim().slice(0, 500) : '';

      if (order.status === 'PENDING_PAYMENT') {
        const checkout = order.checkoutOrderId ? await prisma.checkoutOrder.findUnique({ where: { id: order.checkoutOrderId } }) : null;
        if (checkout?.stripeCheckoutSessionId) {
          await stripeForMerchant(merchantOf(order.merchant).code).checkout.sessions.expire(checkout.stripeCheckoutSessionId).catch(() => undefined);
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
        // Always on the account that took the payment (the order's merchant).
        await stripeForMerchant(merchantOf(order.merchant).code).refunds.create(
          { payment_intent: checkout.stripePaymentIntentId },
          { idempotencyKey: `digitisation-refund-${order.id}` },
        );
        await prisma.$transaction(async (tx: any) => {
          const moved = await tx.digitisationOrder.updateMany({
            where: { id: order.id, status: { in: ['PAID', 'ON_HOLD'] } },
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
