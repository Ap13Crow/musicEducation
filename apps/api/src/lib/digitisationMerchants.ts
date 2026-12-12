import Stripe from 'stripe';
import { GraphQLError } from 'graphql';

// Who sells a digitisation order (docs/plans/digitisation-service.md,
// "Swiss pilot"). mymusic.coach is the storefront for every order; the
// contracting seller and the Stripe account that takes the money depend
// on the order:
//
//  - LLC        Bruneau Music & Media Group LLC (Texas, US). Every order
//               placed before the Swiss pilot, and every non-Swiss order.
//               Uses the shared STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET.
//  - APOLLON_CH Apollon Care AG (Switzerland), seller and lab operator of
//               new Swiss (CH, CHF) orders while the pilot switch is on.
//               Uses its own, separate Stripe account
//               (STRIPE_APOLLON_CH_*), never the shared key.
//
// The merchant is written onto the order when it is created and a
// database trigger (066-digitisation-ch-pilot.sql) refuses to change it,
// so checkout, webhook, reconcile and every refund of an order always go
// to the account that took its payment.

export const MERCHANT_CODES = ['LLC', 'APOLLON_CH'] as const;
export type MerchantCode = (typeof MERCHANT_CODES)[number];

export type Merchant = {
  code: MerchantCode;
  legalName: string;
  country: string;
  // Shown as "mymusic.coach - <sellerLine>" on pages and e-mails.
  sellerLine: string;
  secretKeyEnv: string;
  webhookSecretEnv: string;
  // The Stripe account id (acct_...) the key must belong to; null = not checked.
  accountIdEnv: string | null;
  // The contract terms of this seller (a PolicyDocument kind).
  termsKind: string;
  // Documents shown at checkout, and the ones that must be accepted.
  policyKinds: string[];
  requiredPolicyKinds: string[];
  // Courier pickup (EasyPost) or Swiss Post drop-off with a prepaid label.
  deliveryMethod: DeliveryMethod;
};

export type DeliveryMethod = 'COURIER_PICKUP' | 'SWISS_POST_DROPOFF';

export const MERCHANTS: Record<MerchantCode, Merchant> = {
  LLC: {
    code: 'LLC',
    legalName: 'Bruneau Music & Media Group LLC',
    country: 'US',
    sellerLine: 'a brand of Bruneau Music & Media Group LLC (Texas, US)',
    secretKeyEnv: 'STRIPE_SECRET_KEY',
    webhookSecretEnv: 'STRIPE_WEBHOOK_SECRET',
    accountIdEnv: null,
    termsKind: 'DIGITISATION_TERMS',
    policyKinds: ['DIGITISATION_TERMS', 'PRICE_POLICY', 'USAGE_STORAGE_POLICY', 'PACKING_GUIDE', 'CUSTOMS_NOTICE', 'ORIGINALS_POLICY'],
    requiredPolicyKinds: ['DIGITISATION_TERMS', 'USAGE_STORAGE_POLICY'],
    deliveryMethod: 'COURIER_PICKUP',
  },
  APOLLON_CH: {
    code: 'APOLLON_CH',
    legalName: 'Apollon Care AG',
    country: 'CH',
    sellerLine: 'Swiss orders are sold and digitised by Apollon Care AG (Switzerland)',
    secretKeyEnv: 'STRIPE_APOLLON_CH_SECRET_KEY',
    webhookSecretEnv: 'STRIPE_APOLLON_CH_WEBHOOK_SECRET',
    accountIdEnv: 'STRIPE_APOLLON_CH_ACCOUNT_ID',
    termsKind: 'CH_PILOT_TERMS',
    policyKinds: ['CH_PILOT_TERMS', 'USAGE_STORAGE_POLICY', 'PACKING_GUIDE', 'ORIGINALS_POLICY'],
    requiredPolicyKinds: ['CH_PILOT_TERMS', 'USAGE_STORAGE_POLICY'],
    deliveryMethod: 'SWISS_POST_DROPOFF',
  },
};

export function isMerchantCode(value: unknown): value is MerchantCode {
  return MERCHANT_CODES.includes(value as MerchantCode);
}

// Orders from before the pilot have merchant LLC (the column default), and
// so do Checkout Sessions created before metadata.merchant existed.
export function merchantOf(value: unknown): Merchant {
  return MERCHANTS[isMerchantCode(value) ? value : 'LLC'];
}

// ── Launch switch ───────────────────────────────────────────────────────────
// AdminSetting "digitisation.chPilot.enabled" = "true" opens Swiss orders
// under Apollon Care AG. Anything else (absent, "false") keeps them closed:
// no Swiss checkout, no Swiss payment. This is also the rollback switch.
export const CH_PILOT_SETTING = 'digitisation.chPilot.enabled';
// AdminSetting JSON: the Swiss Post prices and services of the pilot.
export const CH_PILOT_SHIPPING_SETTING = 'digitisation.chPilot.shipping';
export const PILOT_COUNTRY = 'CH';
export const PILOT_CURRENCY = 'CHF';

type SettingsDb = { adminSetting: { findUnique(args: any): Promise<{ value: string } | null> } };

export async function chPilotEnabled(prisma: SettingsDb): Promise<boolean> {
  const row = await prisma.adminSetting.findUnique({ where: { key: CH_PILOT_SETTING } });
  return row?.value === 'true';
}

// The seller of a new order. Switzerland is Apollon-only: with the pilot
// off, Swiss orders are not taken at all (they never fall back to the LLC).
// Every other country keeps the LLC, exactly as before the pilot.
export function merchantForNewOrder(country: string, currency: string, pilotEnabled: boolean): { merchant: Merchant | null; problem: string | null } {
  if (country !== PILOT_COUNTRY) return { merchant: MERCHANTS.LLC, problem: null };
  if (!pilotEnabled) return { merchant: null, problem: 'Orders from Switzerland are not open yet.' };
  if (currency !== PILOT_CURRENCY) return { merchant: null, problem: 'Swiss orders are paid in CHF.' };
  return { merchant: MERCHANTS.APOLLON_CH, problem: null };
}

export type PilotShipping = {
  inboundCents: number;
  returnCents: number;
  inboundService: string;
  returnService: string;
};

// Placeholder prices until the Swiss Post contract prices are entered in
// AdminSetting "digitisation.chPilot.shipping".
export const DEFAULT_PILOT_SHIPPING: PilotShipping = {
  inboundCents: 1200,
  returnCents: 1200,
  inboundService: 'PostPac Priority',
  returnService: 'PostPac Priority',
};

export function parsePilotShipping(value: string | null | undefined): PilotShipping {
  let parsed: any = null;
  try {
    parsed = value ? JSON.parse(value) : null;
  } catch {
    parsed = null;
  }
  const cents = (raw: unknown, fallback: number) => (Number.isInteger(raw) && (raw as number) >= 0 && (raw as number) <= 100_000 ? (raw as number) : fallback);
  const name = (raw: unknown, fallback: string) => (typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 80) : fallback);
  return {
    inboundCents: cents(parsed?.inboundCents, DEFAULT_PILOT_SHIPPING.inboundCents),
    returnCents: cents(parsed?.returnCents, DEFAULT_PILOT_SHIPPING.returnCents),
    inboundService: name(parsed?.inboundService, DEFAULT_PILOT_SHIPPING.inboundService),
    returnService: name(parsed?.returnService, DEFAULT_PILOT_SHIPPING.returnService),
  };
}

export async function pilotShipping(prisma: SettingsDb): Promise<PilotShipping> {
  const row = await prisma.adminSetting.findUnique({ where: { key: CH_PILOT_SHIPPING_SETTING } });
  return parsePilotShipping(row?.value);
}

// ── Stripe per merchant ─────────────────────────────────────────────────────
const unavailable = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'SERVICE_UNAVAILABLE' } });
};

export function merchantSecretKey(code: MerchantCode, env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env[MERCHANTS[code].secretKeyEnv]?.trim() || null;
  if (!key) return null;
  // The pilot account must never be the shared LLC account.
  if (code !== 'LLC' && key === env.STRIPE_SECRET_KEY?.trim()) return null;
  return key;
}

export function merchantWebhookSecret(code: MerchantCode, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = env[MERCHANTS[code].webhookSecretEnv]?.trim() || null;
  if (!secret) return null;
  if (code !== 'LLC' && secret === env.STRIPE_WEBHOOK_SECRET?.trim()) return null;
  return secret;
}

export function merchantAccountId(code: MerchantCode, env: NodeJS.ProcessEnv = process.env): string | null {
  const name = MERCHANTS[code].accountIdEnv;
  return name ? env[name]?.trim() || null : null;
}

// Key prefix sk_live_/rk_live_ = live mode; anything else is test mode.
export function keyIsLive(key: string): boolean {
  return /^(sk|rk)_live_/.test(key);
}

// Overridable in tests (no real Stripe calls there). LLC delegates to the
// existing resolvers/digitisationOrders.ts stripeProvider so its tests and
// behaviour stay as they were.
export const merchantStripeProvider = {
  llc: null as null | (() => Stripe),
  get(code: MerchantCode): Stripe {
    if (code === 'LLC') {
      if (this.llc) return this.llc();
      if (!process.env.STRIPE_SECRET_KEY) unavailable('Online payment is not configured.');
      return new Stripe(process.env.STRIPE_SECRET_KEY!);
    }
    const key = merchantSecretKey(code);
    if (!key) unavailable('Payment for Swiss orders is not configured.');
    return new Stripe(key!);
  },
};

export function stripeForMerchant(code: MerchantCode): Stripe {
  return merchantStripeProvider.get(code);
}

// The pilot key must belong to Apollon's own account (STRIPE_APOLLON_CH_
// ACCOUNT_ID): this catches a key pasted into the wrong setting before any
// customer pays. Cached for 10 minutes per process.
const verified = new Map<string, number>();
export async function verifyMerchantAccount(code: MerchantCode, now = Date.now()): Promise<string | null> {
  if (code === 'LLC') return null;
  const expected = merchantAccountId(code);
  if (!expected) unavailable('Payment for Swiss orders is not configured (account id missing).');
  const key = merchantSecretKey(code) ?? unavailable('Payment for Swiss orders is not configured.');
  const cacheKey = `${code}:${expected}:${key.slice(-6)}`;
  if ((verified.get(cacheKey) ?? 0) > now) return expected!;
  const account = await stripeForMerchant(code).accounts.retrieveCurrent();
  if (account.id !== expected) {
    unavailable('Payment for Swiss orders is misconfigured (the Stripe key belongs to another account).');
  }
  verified.set(cacheKey, now + 10 * 60_000);
  return expected!;
}

export function clearMerchantAccountCache() {
  verified.clear();
}

// What the order page and checkout show: the storefront, the legal seller
// and the version of the seller's terms that applies.
export function sellerInfo(merchant: Merchant, policies: Array<{ id: string; kind: string; version: number; title?: string | null }>) {
  const terms = policies.find((doc) => doc.kind === merchant.termsKind) ?? null;
  return {
    code: merchant.code,
    storefront: 'mymusic.coach',
    legalName: merchant.legalName,
    country: merchant.country,
    sellerLine: merchant.sellerLine,
    deliveryMethod: merchant.deliveryMethod,
    policyKind: merchant.termsKind,
    policyId: terms?.id ?? null,
    policyVersion: terms?.version ?? null,
    policyTitle: terms?.title ?? null,
  };
}

// ── Checking a paid Checkout Session against its order ──────────────────────
export type SessionCheck = { ok: true } | { ok: false; reason: string };

// The session must be ours and belong to this order and merchant: the
// endpoint (or key) it came through, the order's merchant, the metadata,
// the customer, and - for the pilot - the account and mode.
export function checkDigitisationSession(
  session: { id: string; livemode?: boolean; metadata?: Record<string, string> | null },
  order: { id: string; number: string; userId: string; merchant?: string | null; merchantAccountRef?: string | null },
  receivedAs: MerchantCode,
  context: { accountId?: string | null; eventAccount?: string | null; keyLive?: boolean | null } = {},
): SessionCheck {
  const meta = session.metadata ?? {};
  const orderMerchant = merchantOf(order.merchant).code;
  if (orderMerchant !== receivedAs) return { ok: false, reason: `order ${order.number} belongs to ${orderMerchant}, payment arrived for ${receivedAs}` };
  if (merchantOf(meta.merchant).code !== orderMerchant) return { ok: false, reason: `session merchant ${meta.merchant ?? 'LLC'} does not match ${orderMerchant}` };
  if (meta.type !== 'digitisation' || meta.refId !== order.id) return { ok: false, reason: 'session is not for this order' };
  if (meta.userId !== order.userId) return { ok: false, reason: 'session customer does not match the order' };
  if (meta.orderNumber && meta.orderNumber !== order.number) return { ok: false, reason: 'session order number does not match' };
  if (receivedAs !== 'LLC') {
    // A Connect event of some other account carries event.account; the
    // pilot account's own events never do.
    if (context.eventAccount) return { ok: false, reason: `event from connected account ${context.eventAccount}` };
    if (!order.merchantAccountRef || (context.accountId && order.merchantAccountRef !== context.accountId)) {
      return { ok: false, reason: 'order account does not match the configured Swiss account' };
    }
    if (context.keyLive != null && session.livemode != null && session.livemode !== context.keyLive) {
      return { ok: false, reason: 'test/live mode of the payment does not match the key' };
    }
  }
  return { ok: true };
}
