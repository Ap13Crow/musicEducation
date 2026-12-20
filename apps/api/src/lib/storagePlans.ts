import Stripe from 'stripe';
import type { PrismaClient } from '@my-music-coach/database';
import { periodEnd, safeReturnPath } from './membership.js';
import { fxTable, type FxTable } from './fxRates.js';
import { GB } from './recordingStorage.js';

// Paid storage plans for teachers' own recordings (docs/plans/
// teacher-recordings.md, step 3).
//
// A plan adds space on top of the free 5 GB (decision 1): Storage 20 / 50 /
// 100 / 200 for CHF 5 / 10 / 15 / 20 a month. Plans and CHF prices are
// admin settings; nothing is sold until an admin sets
// recordings.storage.plansOnSale = "true", which needs a verified off-site
// backup and room on the disk (lib/storageCapacity.ts, step 5).
//
// CHF is the baseline (decision 4): each person pays in CHF, EUR, USD or
// GBP, converted at the ECB reference rate and rounded to a whole unit. The
// amount is fixed when the plan starts and changes only when the plan does.
//
// The StorageSubscription row follows Stripe as the Plus membership does
// (lib/membership.ts): written at checkout, re-read from Stripe once its
// period has run out, and on customer.subscription.* events when sent.

export const STORAGE_PLANS_KEY = 'recordings.storage.plans';
export const STORAGE_ON_SALE_KEY = 'recordings.storage.plansOnSale';
export const STORAGE_CURRENCIES = ['CHF', 'EUR', 'USD', 'GBP'] as const;
export type StorageCurrency = (typeof STORAGE_CURRENCIES)[number];

export type StoragePlan = { id: string; gigabytes: number; priceChf: number };

export const DEFAULT_STORAGE_PLANS: StoragePlan[] = [
  { id: 'S20', gigabytes: 20, priceChf: 5 },
  { id: 'S50', gigabytes: 50, priceChf: 10 },
  { id: 'S100', gigabytes: 100, priceChf: 15 },
  { id: 'S200', gigabytes: 200, priceChf: 20 },
];

const ACTIVE_STATUSES = new Set(['active', 'trialing', 'past_due']);
const RECHECK_MS = 60 * 60 * 1000;

export class StoragePlanError extends Error {}

function stripe(): Stripe {
  if (!process.env.STRIPE_SECRET_KEY) throw new StoragePlanError('Payments are not configured.');
  return new Stripe(process.env.STRIPE_SECRET_KEY);
}

// ── Plans and prices ─────────────────────────────────────────────────────

export function validateStoragePlans(raw: unknown): StoragePlan[] {
  if (!Array.isArray(raw)) throw new StoragePlanError('Plans must be a list.');
  if (raw.length === 0 || raw.length > 8) throw new StoragePlanError('Offer between 1 and 8 plans.');
  const plans = raw.map((entry: any, index) => {
    const id = String(entry?.id ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9_]{1,20}$/.test(id)) throw new StoragePlanError(`Plan ${index + 1}: the id is 1-20 letters, digits or _.`);
    const gigabytes = Number(entry?.gigabytes);
    if (!Number.isInteger(gigabytes) || gigabytes < 1 || gigabytes > 10_000) throw new StoragePlanError(`Plan ${id}: the extra space is a whole number of GB (1-10,000).`);
    const priceChf = Number(entry?.priceChf);
    if (!Number.isFinite(priceChf) || priceChf < 1 || priceChf > 1000) throw new StoragePlanError(`Plan ${id}: the price is CHF 1-1,000 a month.`);
    return { id, gigabytes, priceChf: Math.round(priceChf * 100) / 100 };
  });
  if (new Set(plans.map((plan) => plan.id)).size !== plans.length) throw new StoragePlanError('Each plan needs its own id.');
  return plans.sort((a, b) => a.gigabytes - b.gigabytes);
}

export function parseStoragePlans(value: string | null | undefined): StoragePlan[] {
  if (!value) return DEFAULT_STORAGE_PLANS;
  try {
    return validateStoragePlans(JSON.parse(value));
  } catch {
    return DEFAULT_STORAGE_PLANS;
  }
}

export function isStorageCurrency(value: unknown): value is StorageCurrency {
  return STORAGE_CURRENCIES.includes(value as StorageCurrency);
}

// CHF -> the person's currency at the ECB rate (table: units per 1 EUR),
// rounded to a whole unit, at least 1. Returned in cents.
export function localPriceCents(priceChf: number, currency: StorageCurrency, table: FxTable): number {
  if (currency === 'CHF') return Math.round(priceChf * 100);
  const rate = table[currency];
  if (!table.CHF || !rate) throw new StoragePlanError(`No exchange rate for ${currency}.`);
  return Math.max(1, Math.round((priceChf / table.CHF) * rate)) * 100;
}

// Step 5: no new space is sold while the space promised passes 150% of the
// disk (lib/storageCapacity.ts).
async function assertCapacityForPlans(prisma: PrismaClient) {
  const { storageCapacity } = await import('./storageCapacity.js');
  if ((await storageCapacity(prisma)).plansPaused) {
    throw new StoragePlanError('New storage plans are paused for the moment - please try again later or contact us.');
  }
}

export async function storagePlanSettings(prisma: PrismaClient) {
  const rows = await prisma.adminSetting.findMany({ where: { key: { in: [STORAGE_PLANS_KEY, STORAGE_ON_SALE_KEY] } } });
  const value = (key: string) => rows.find((row: { key: string }) => row.key === key)?.value ?? null;
  return { plans: parseStoragePlans(value(STORAGE_PLANS_KEY)), onSale: value(STORAGE_ON_SALE_KEY) === 'true' };
}

export async function storagePlanOffer(prisma: PrismaClient, currency: StorageCurrency, table?: FxTable) {
  const { plans, onSale } = await storagePlanSettings(prisma);
  const fx = table ?? (await fxTable());
  return {
    onSale,
    currency,
    plans: plans.map((plan) => ({ ...plan, currency, amountCents: localPriceCents(plan.priceChf, currency, fx) })),
  };
}

// ── The person's subscription ────────────────────────────────────────────

type Row = {
  userId: string;
  plan: string;
  bytes: bigint | number;
  status: string;
  stripeSubscriptionId: string;
  currentPeriodEnd: Date;
  checkedAt: Date;
  currency: string;
  amountCents: number;
  cancelAtPeriodEnd: boolean;
};

export function storageSubscriptionActive(row: { status: string; currentPeriodEnd: Date } | null, now = new Date()): boolean {
  return Boolean(row && ACTIVE_STATUSES.has(row.status) && row.currentPeriodEnd > now);
}

export async function saveStorageSubscription(
  prisma: PrismaClient,
  userId: string,
  fixed: { plan: string; bytes: bigint | number; currency: string; amountCents: number },
  subscription: Stripe.Subscription,
  options: { newPlan?: boolean } = {},
) {
  const data = {
    plan: fixed.plan,
    bytes: BigInt(fixed.bytes),
    currency: fixed.currency,
    amountCents: fixed.amountCents,
    status: subscription.status,
    stripeSubscriptionId: subscription.id,
    stripeCustomerId: typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id ?? null,
    currentPeriodEnd: periodEnd(subscription),
    cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
    checkedAt: new Date(),
    // Buying a plan again ends a grace period.
    ...(options.newPlan ? { overQuotaSince: null, graceReminders: 0, graceDeletedAt: null } : {}),
  };
  return (prisma as any).storageSubscription.upsert({ where: { userId }, create: { userId, ...data }, update: data });
}

// The row, refreshed from Stripe once its period has passed (at most hourly).
export async function currentStorageSubscription(prisma: PrismaClient, userId: string, now = Date.now()): Promise<Row | null> {
  const row: Row | null = await (prisma as any).storageSubscription.findUnique({ where: { userId } });
  if (!row) return null;
  if (row.currentPeriodEnd.getTime() > now || now - row.checkedAt.getTime() < RECHECK_MS || !ACTIVE_STATUSES.has(row.status)) return row;
  try {
    const subscription = await stripe().subscriptions.retrieve(row.stripeSubscriptionId);
    return await saveStorageSubscription(prisma, userId, row, subscription);
  } catch {
    return (prisma as any).storageSubscription.update({ where: { userId }, data: { checkedAt: new Date(now) } });
  }
}

// The extra bytes of an active plan (0 without one).
export async function activePlanBytes(prisma: PrismaClient, userId: string): Promise<number> {
  const row = await currentStorageSubscription(prisma, userId);
  return storageSubscriptionActive(row) ? Number(row!.bytes) : 0;
}

// ── Checkout, plan changes, cancellation ─────────────────────────────────

export async function createStorageCheckout(
  prisma: PrismaClient,
  user: { id: string; role: string; email?: string | null },
  planId: string,
  currency: StorageCurrency,
  frontendUrl: string,
) {
  if (user.role !== 'TEACHER') throw new StoragePlanError('Storage plans are for teachers.');
  const offer = await storagePlanOffer(prisma, currency);
  if (!offer.onSale) throw new StoragePlanError('Storage plans are not on sale yet.');
  await assertCapacityForPlans(prisma);
  const plan = offer.plans.find((candidate) => candidate.id === planId);
  if (!plan) throw new StoragePlanError('Unknown storage plan.');
  if (storageSubscriptionActive(await currentStorageSubscription(prisma, user.id))) {
    throw new StoragePlanError('You already have a storage plan. Change it instead.');
  }
  const bytes = plan.gigabytes * GB;
  const metadata = { userId: user.id, type: 'storage', refId: plan.id, currency, amountCents: String(plan.amountCents), bytes: String(bytes) };
  const back = safeReturnPath('/dashboard/teacher/recordings')!;
  const session = await stripe().checkout.sessions.create({
    mode: 'subscription',
    payment_method_types: ['card'],
    line_items: [
      {
        price_data: {
          currency: currency.toLowerCase(),
          product_data: { name: 'MyMusic.Coach recording space', description: `+${plan.gigabytes} GB for your private recordings` },
          unit_amount: plan.amountCents,
          recurring: { interval: 'month' },
        },
        quantity: 1,
      },
    ],
    ...(user.email ? { customer_email: user.email } : {}),
    metadata,
    subscription_data: { metadata },
    success_url: `${frontendUrl}${back}?space=added&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${frontendUrl}${back}?space=cancelled`,
  });
  return { sessionId: session.id, checkoutUrl: session.url! };
}

// From the webhook (checkout.session.completed), or from the return page
// when the webhook has not arrived yet. Only for the session's own buyer.
export async function activateStorageFromCheckout(prisma: PrismaClient, session: Stripe.Checkout.Session) {
  const meta = session.metadata ?? {};
  const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
  if (meta.type !== 'storage' || !meta.userId || !subscriptionId) return null;
  const existing = await (prisma as any).storageSubscription.findUnique({ where: { userId: meta.userId } });
  const subscription = await stripe().subscriptions.retrieve(subscriptionId);
  return saveStorageSubscription(
    prisma,
    meta.userId,
    { plan: String(meta.refId), bytes: BigInt(meta.bytes ?? 0), currency: String(meta.currency ?? session.currency ?? 'CHF').toUpperCase(), amountCents: Number(meta.amountCents ?? session.amount_total ?? 0) },
    subscription,
    { newPlan: existing?.stripeSubscriptionId !== subscription.id },
  );
}

export async function confirmStorageCheckout(prisma: PrismaClient, userId: string, sessionId: string) {
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw new StoragePlanError('Unknown checkout.');
  const session = await stripe().checkout.sessions.retrieve(sessionId);
  if (session.metadata?.type !== 'storage' || session.metadata?.userId !== userId) throw new StoragePlanError('Unknown checkout.');
  if (session.status !== 'complete') return null;
  return activateStorageFromCheckout(prisma, session);
}

// customer.subscription.updated / deleted.
export async function syncStorageSubscription(prisma: PrismaClient, subscription: Stripe.Subscription) {
  const row = await (prisma as any).storageSubscription.findUnique({ where: { stripeSubscriptionId: subscription.id } });
  if (!row) return null;
  return saveStorageSubscription(prisma, row.userId, row, subscription);
}

// Upgrade or downgrade, prorated by Stripe, in the currency the plan was
// bought in (Stripe cannot change a subscription's currency). A smaller
// plan must still hold what is stored.
export async function changeStoragePlan(prisma: PrismaClient, userId: string, planId: string, usedBytes: number, freeBytes: number) {
  const row = await currentStorageSubscription(prisma, userId);
  if (!row || !storageSubscriptionActive(row)) throw new StoragePlanError('You have no storage plan to change.');
  if (row.plan === planId) throw new StoragePlanError('That is your plan already.');
  const currency = row.currency as StorageCurrency;
  const offer = await storagePlanOffer(prisma, currency);
  if (!offer.onSale) throw new StoragePlanError('Storage plans are not on sale at the moment.');
  const plan = offer.plans.find((candidate) => candidate.id === planId);
  if (!plan) throw new StoragePlanError('Unknown storage plan.');
  const bytes = plan.gigabytes * GB;
  // Upgrades promise more space: paused like new plans (downgrades never).
  if (bytes > Number(row.bytes)) await assertCapacityForPlans(prisma);
  if (usedBytes > freeBytes + bytes) {
    throw new StoragePlanError(`Your private recordings use more than ${plan.gigabytes + Math.round(freeBytes / GB)} GB. Delete or publish some before you choose this plan.`);
  }
  const client = stripe();
  const subscription = await client.subscriptions.retrieve(row.stripeSubscriptionId);
  const item = subscription.items.data[0];
  const product = typeof item.price.product === 'string' ? item.price.product : item.price.product.id;
  const metadata = { ...(subscription.metadata ?? {}), refId: plan.id, amountCents: String(plan.amountCents), bytes: String(bytes) };
  const updated = await client.subscriptions.update(row.stripeSubscriptionId, {
    items: [{ id: item.id, price_data: { currency: currency.toLowerCase(), product, unit_amount: plan.amountCents, recurring: { interval: 'month' } } }],
    proration_behavior: 'create_prorations',
    cancel_at_period_end: false,
    metadata,
  });
  return saveStorageSubscription(prisma, userId, { plan: plan.id, bytes, currency, amountCents: plan.amountCents }, updated);
}

export async function setStorageCancellation(prisma: PrismaClient, userId: string, cancel: boolean) {
  const row = await currentStorageSubscription(prisma, userId);
  if (!row || !storageSubscriptionActive(row)) throw new StoragePlanError('You have no active storage plan.');
  const subscription = await stripe().subscriptions.update(row.stripeSubscriptionId, { cancel_at_period_end: cancel });
  return saveStorageSubscription(prisma, userId, row, subscription);
}
