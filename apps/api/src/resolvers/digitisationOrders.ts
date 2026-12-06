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
import { enqueueMail, recipientAddresses } from '../lib/mailOutbox.js';
import { currentPriceList, digitisationEnabled } from './digitisation.js';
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

const REQUIRED_POLICY_KINDS = POLICY_KINDS.filter((entry) => entry.required).map((entry) => entry.kind) as string[];

async function currentPolicies(prisma: Prisma) {
  const now = new Date();
  const published = await prisma.policyDocument.findMany({ where: { publishedAt: { not: null, lte: now }, effectiveAt: { lte: now } } });
  return POLICY_KINDS.map((entry) => currentPolicy(published, entry.kind, now))
    .filter((doc): doc is NonNullable<typeof doc> => Boolean(doc))
    .map((doc) => ({ id: doc.id, kind: doc.kind, version: doc.version, title: doc.title, required: REQUIRED_POLICY_KINDS.includes(doc.kind) }));
}

// Everything checkout needs to know, computed on the server: the quote,
// the lab, shipping, insurance, pickup dates and the documents to accept.
// `problems` lists why an order cannot be placed right now.
async function prepareCheckout(prisma: Prisma, input: any, user: GraphQLContext['user']) {
  const problems: string[] = [];
  const isAdmin = user?.role === 'ADMIN';
  if (!(await digitisationEnabled(prisma)) && !isAdmin) problems.push('The digitisation service is not open yet.');

  const list = await currentPriceList(prisma);
  let quote;
  try {
    quote = computeQuote(input ?? {}, list.table, list.rules);
  } catch (error) {
    if (error instanceof QuoteError) return badInput(error.message);
    throw error;
  }
  if (quote.unavailable.length) problems.push(`Not available at the moment: ${quote.unavailable.join(', ')}.`);

  const originals = String(input?.originals ?? 'RETURN') as OriginalsChoice;
  if (!ORIGINALS_CHOICES.includes(originals)) badInput('Choose what happens to your originals.');

  const labs = await prisma.digitisationLab.findMany();
  const lab = routeToLab(labs, quote.country);
  if (!lab) problems.push('We cannot collect from your country at the moment.');

  let totals;
  try {
    totals = checkoutTotals(quote, {
      labCountry: lab?.country ?? 'CH',
      originals,
      declaredValueCents: Math.trunc(Number(input?.declaredValueCents ?? 0)),
      insured: input?.insured === true,
      rules: list.rules,
    });
  } catch (error) {
    if (error instanceof OrderInputError) return badInput(error.message);
    throw error;
  }

  const policies = await currentPolicies(prisma);
  const missing = REQUIRED_POLICY_KINDS.filter((kind) => !policies.some((doc) => doc.kind === kind));
  if (missing.length) problems.push('Our terms are not published yet.');

  return {
    quote,
    totals,
    originals,
    lab,
    priceVersionId: list.version.id,
    policies,
    pickupDates: lab ? pickupDates(lab) : [],
    problems,
  };
}

function presentOrder(order: any, viewer: { id: string; role: string }) {
  const isAdmin = viewer.role === 'ADMIN';
  return {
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

const ORDER_INCLUDE = { lines: true, events: true, user: { select: { id: true, email: true, profile: { select: { displayName: true, notificationEmail: true } } } } } as const;

async function loadOrder(prisma: Prisma, number: string, viewer: { id: string; role: string }) {
  const order = await prisma.digitisationOrder.findUnique({ where: { number: String(number) }, include: ORDER_INCLUDE });
  if (!order || (order.userId !== viewer.id && viewer.role !== 'ADMIN')) notFound();
  return order!;
}

async function queueOrderMail(
  tx: any,
  kind: 'ORDER_CONFIRMED' | 'ORDER_CANCELLED',
  order: any,
  user: { email: string | null; profile?: { displayName?: string | null; notificationEmail?: string | null } | null },
) {
  const recipients = recipientAddresses(user.email, user.profile?.notificationEmail);
  if (!recipients.length) return;
  const name = user.profile?.displayName || user.email?.split('@')[0] || 'there';
  const { subject, html } = await digitisationOrderMail(tx, kind, order, { name }, getFrontendUrl());
  await enqueueMail(tx, { kind: 'DIGITISATION', recipients, subject, html });
}

async function createStripeSession(order: any, email: string | null) {
  const frontendUrl = getFrontendUrl();
  const metadata = { userId: order.userId, type: 'digitisation', refId: order.id, orderNumber: order.number };
  const service = order.quote.serviceCents as number;
  const extras = (order.lines as any[]).filter((line) => ['SHIPPING_PICKUP', 'SHIPPING_RETURN', 'INSURANCE'].includes(line.sku));
  return stripeProvider.get().checkout.sessions.create({
    mode: 'payment',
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
    payment_intent_data: { metadata, description: `mymusic.coach digitisation ${order.number}` },
  });
}

// Called from the Stripe webhook and from the success page. Idempotent: only
// the call that moves the order out of PENDING_PAYMENT records the event and
// queues the confirmation mail.
export async function applyPaidDigitisationCheckout(prisma: PrismaClient, session: Stripe.Checkout.Session, payment: { id: string }) {
  const orderId = session.metadata?.refId;
  if (!orderId) return;
  const order = await prisma.digitisationOrder.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
  if (!order) {
    logger.error({ orderId, sessionId: session.id }, 'Paid digitisation session without an order');
    return;
  }
  const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
  const amountMatches = session.amount_total === order.totalCents && session.currency?.toUpperCase() === order.currency;

  if (order.status === 'CANCELLED') {
    // Paid after the customer cancelled (an old payment tab): give it back.
    if (paymentIntentId) {
      await stripeProvider.get().refunds.create({ payment_intent: paymentIntentId }, { idempotencyKey: `digitisation-late-refund-${order.id}` });
    }
    await prisma.$transaction(async (tx: any) => {
      const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: 'CANCELLED' }, data: { status: 'REFUNDED', refundedAt: new Date() } });
      if (moved.count === 0) return;
      await tx.orderEvent.create({ data: { orderId: order.id, type: 'REFUNDED', message: 'A payment arrived after the order was cancelled and was refunded in full.', data: { sessionId: session.id } } });
    });
    return;
  }

  await prisma.$transaction(async (tx: any) => {
    const moved = await tx.digitisationOrder.updateMany({
      where: { id: order.id, status: 'PENDING_PAYMENT' },
      data: { status: amountMatches ? 'PAID' : 'ON_HOLD', paidAt: new Date() },
    });
    if (moved.count === 0) return;
    if (order.checkoutOrderId) {
      await tx.checkoutOrder.update({
        where: { id: order.checkoutOrderId },
        data: { status: 'PAID', paymentId: payment.id, stripeCheckoutSessionId: session.id, stripePaymentIntentId: paymentIntentId },
      });
    }
    await tx.orderEvent.create({
      data: { orderId: order.id, type: 'PAID', message: 'Payment received - thank you! We are booking the courier pickup.', data: { sessionId: session.id } },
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
    await queueOrderMail(tx, 'ORDER_CONFIRMED', { ...order, status: amountMatches ? 'PAID' : 'ON_HOLD' }, order.user);
  });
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
      const prepared = await prepareCheckout(prisma, input, user);
      if (prepared.problems.length) badInput(prepared.problems.join(' '));
      const lab = prepared.lab!;

      let pickupAddress;
      let returnAddress = null;
      try {
        pickupAddress = validateAddress(input?.pickupAddress, 'Pickup address');
        if (prepared.originals === 'RETURN') {
          returnAddress = input?.returnAddress ? validateAddress(input.returnAddress, 'Return address') : pickupAddress;
        }
      } catch (error) {
        if (error instanceof OrderInputError) return badInput(error.message);
        throw error;
      }
      if (pickupAddress.country !== prepared.quote.country) badInput('The pickup address must be in the country you chose for the prices.');
      if (returnAddress && returnAddress.country !== prepared.quote.country) badInput('The return address must be in the same country as the pickup.');
      const pickupDate = String(input?.pickupDate ?? '');
      if (!prepared.pickupDates.includes(pickupDate)) badInput('Choose one of the offered pickup days.');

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
            originalsChoice: prepared.originals,
            pickupAddress,
            returnAddress: returnAddress ?? undefined,
            pickupDate,
            declaredValueCents: Math.trunc(Number(input?.declaredValueCents ?? 0)),
            insured: input?.insured === true,
            priceVersionId: prepared.priceVersionId,
            quote: { ...prepared.quote, serviceCents: prepared.totals.serviceCents, shippingEstimated: prepared.totals.shippingEstimated },
            totalCents: prepared.totals.totalCents,
            acceptedPolicies: prepared.policies.filter((doc) => accepted.has(doc.id)).map(({ id, kind, version }) => ({ id, kind, version })),
            customerNotes,
            checkoutOrderId: checkout.id,
            lines: { create: allLines.map((line, position) => ({ position, sku: line.sku, label: line.label, quantity: line.quantity, unitCents: line.unitCents, totalCents: line.totalCents })) },
            events: {
              create: [{ type: 'CREATED', message: `Order placed: ${prepared.quote.itemCount} item${prepared.quote.itemCount === 1 ? '' : 's'}, pickup on ${new Date(`${pickupDate}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}.`, actorId: user.id }],
            },
          },
          include: { lines: true },
        });
      });

      try {
        const session = await createStripeSession(order, account?.email ?? null);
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
      const session = await createStripeSession(order, order.user?.email ?? null);
      if (order.checkoutOrderId) await prisma.checkoutOrder.update({ where: { id: order.checkoutOrderId }, data: { stripeCheckoutSessionId: session.id } });
      return { number: order.number, checkoutUrl: session.url };
    },

    // The success page confirms the payment directly with Stripe, so the
    // order shows as paid even before the webhook arrives.
    async reconcileDigitisationPayment(_: unknown, { sessionId }: { sessionId: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) badInput('Invalid Checkout Session.');
      const session = await stripeProvider.get().checkout.sessions.retrieve(sessionId);
      if (session.metadata?.type !== 'digitisation' || session.metadata?.userId !== user.id || !session.metadata?.refId) {
        throw new GraphQLError('This payment could not be verified.', { extensions: { code: 'FORBIDDEN' } });
      }
      if (session.payment_status === 'paid') {
        const { recordSucceededCheckoutPayment } = await import('./payments.js');
        const payment = await recordSucceededCheckoutPayment(prisma as any, session);
        await applyPaidDigitisationCheckout(prisma as any, session, payment);
      }
      const order = await prisma.digitisationOrder.findUnique({ where: { id: session.metadata.refId }, include: ORDER_INCLUDE });
      if (!order) notFound();
      return presentOrder(order, user);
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
          await stripeProvider.get().checkout.sessions.expire(checkout.stripeCheckoutSessionId).catch(() => undefined);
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
        await stripeProvider.get().refunds.create({ payment_intent: checkout.stripePaymentIntentId }, { idempotencyKey: `digitisation-refund-${order.id}` });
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
