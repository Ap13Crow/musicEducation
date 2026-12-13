import Stripe from 'stripe';
import { createHash } from 'node:crypto';
import { GraphQLError } from 'graphql';
import { logisticsApiKey } from './logisticsCredentials.js';

// Who sells a digitisation order (docs/plans/digitisation-service.md,
// "Swiss pilot"). mymusic.coach is the storefront for every order; the
// contracting seller and the Stripe account that takes the money depend
// on the order:
//
//  - LLC        Bruneau Music & Media Group LLC (Texas, US). Every order
//               placed before the Swiss pilot, and every non-Swiss order.
//               Uses the shared STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET.
//  - APOLLON_CH Apollon Care AG (Switzerland), seller and lab operator of
//               new orders from the pilot markets (Switzerland, plus DE, FR,
//               GB, US once listed), all shipped to its Swiss lab. Admin
//               test orders only until a market is explicitly activated for
//               live orders. Uses its own, separate Stripe account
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
  // Optional keys and webhook secrets per mode, kept besides the active
  // ones: an order is always refunded (and its webhook verified) in the
  // mode it was sold in - a test payment stays refundable after the live
  // key is installed.
  modeKeyEnv: Record<'TEST' | 'LIVE', string>;
  modeWebhookSecretEnv: Record<'TEST' | 'LIVE', string>;
  // The contract terms of this seller (a PolicyDocument kind).
  termsKind: string;
  // Documents shown at checkout, and the ones that must be accepted.
  policyKinds: string[];
  requiredPolicyKinds: string[];
};

// Every new order ships with a prepaid drop-off label on its route
// (lib/digitisationRoutes.ts), whoever sells it. COURIER_PICKUP is only on
// orders placed before.
export type DeliveryMethod = 'COURIER_PICKUP' | 'DROP_OFF';
export const NEW_ORDER_DELIVERY: DeliveryMethod = 'DROP_OFF';

export const MERCHANTS: Record<MerchantCode, Merchant> = {
  LLC: {
    code: 'LLC',
    legalName: 'Bruneau Music & Media Group LLC',
    country: 'US',
    sellerLine: 'a brand of Bruneau Music & Media Group LLC (Texas, US)',
    secretKeyEnv: 'STRIPE_SECRET_KEY',
    webhookSecretEnv: 'STRIPE_WEBHOOK_SECRET',
    accountIdEnv: null,
    modeKeyEnv: { TEST: 'STRIPE_TEST_SECRET_KEY', LIVE: 'STRIPE_LIVE_SECRET_KEY' },
    modeWebhookSecretEnv: { TEST: 'STRIPE_TEST_WEBHOOK_SECRET', LIVE: 'STRIPE_LIVE_WEBHOOK_SECRET' },
    termsKind: 'DIGITISATION_TERMS',
    policyKinds: ['DIGITISATION_TERMS', 'PRICE_POLICY', 'USAGE_STORAGE_POLICY', 'PACKING_GUIDE', 'CUSTOMS_NOTICE', 'ORIGINALS_POLICY'],
    requiredPolicyKinds: ['DIGITISATION_TERMS', 'USAGE_STORAGE_POLICY'],
  },
  APOLLON_CH: {
    code: 'APOLLON_CH',
    legalName: 'Apollon Care AG',
    country: 'CH',
    sellerLine: 'sold and digitised by Apollon Care AG (Switzerland)',
    secretKeyEnv: 'STRIPE_APOLLON_CH_SECRET_KEY',
    webhookSecretEnv: 'STRIPE_APOLLON_CH_WEBHOOK_SECRET',
    accountIdEnv: 'STRIPE_APOLLON_CH_ACCOUNT_ID',
    modeKeyEnv: { TEST: 'STRIPE_APOLLON_CH_TEST_SECRET_KEY', LIVE: 'STRIPE_APOLLON_CH_LIVE_SECRET_KEY' },
    modeWebhookSecretEnv: { TEST: 'STRIPE_APOLLON_CH_TEST_WEBHOOK_SECRET', LIVE: 'STRIPE_APOLLON_CH_LIVE_WEBHOOK_SECRET' },
    termsKind: 'CH_PILOT_TERMS',
    policyKinds: ['CH_PILOT_TERMS', 'USAGE_STORAGE_POLICY', 'PACKING_GUIDE', 'ORIGINALS_POLICY'],
    requiredPolicyKinds: ['CH_PILOT_TERMS', 'USAGE_STORAGE_POLICY'],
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
export const PILOT_COUNTRY = 'CH';
export const PILOT_CURRENCY = 'CHF';

type SettingsDb = { adminSetting: { findUnique(args: any): Promise<{ value: string } | null> } };

export async function chPilotEnabled(prisma: SettingsDb): Promise<boolean> {
  const row = await prisma.adminSetting.findUnique({ where: { key: CH_PILOT_SETTING } });
  return row?.value === 'true';
}

// ── Who sells, and whether the order can be taken ───────────────────────────
// The seller depends on settings only, never on which Stripe key is
// installed:
//  - Switzerland, and every other pilot origin listed in AdminSetting
//    "digitisation.chPilot.markets" (DE, FR, GB, US), is sold by Apollon.
//    Such a market never falls back to the LLC; removing it from the list
//    is the explicit way back.
//  - Every other country: the LLC, exactly as before the pilot.
// Whether an Apollon order can be taken right now:
//  - LIVE (public): the pilot is on, the market was explicitly activated
//    (setDigitisationApollonLive, AdminSetting "digitisation.chPilot.
//    liveMarkets") and Apollon's live key is installed;
//  - TEST: the pilot is on, Apollon's key is a TEST key, and the buyer is
//    an admin (Stripe test payments, nothing is charged);
//  - otherwise the checkout is closed for that market - for everybody.
export const PILOT_MARKETS = ['CH', 'DE', 'FR', 'GB', 'US'] as const;
export const CH_PILOT_MARKETS_SETTING = 'digitisation.chPilot.markets';
export const CH_PILOT_LIVE_SETTING = 'digitisation.chPilot.liveMarkets';
export type SellerMode = 'LIVE' | 'TEST';

async function marketList(prisma: SettingsDb, key: string): Promise<string[]> {
  const row = await prisma.adminSetting.findUnique({ where: { key } });
  try {
    const list = JSON.parse(row?.value ?? '[]');
    return Array.isArray(list) ? list.filter((code) => PILOT_MARKETS.includes(code)) : [];
  } catch {
    return [];
  }
}

// The pilot markets: Switzerland always, plus the listed origins.
export async function apollonPilotMarkets(prisma: SettingsDb): Promise<string[]> {
  return [PILOT_COUNTRY, ...(await marketList(prisma, CH_PILOT_MARKETS_SETTING)).filter((code) => code !== PILOT_COUNTRY)];
}

// The markets explicitly activated for live (public) Apollon orders.
export async function apollonLiveMarkets(prisma: SettingsDb): Promise<string[]> {
  return marketList(prisma, CH_PILOT_LIVE_SETTING);
}

// ── Activation is bound to the credentials it was made with ─────────────────
// Activating a market records a fingerprint of the live credentials in use
// (Apollon's live Stripe key, account id and webhook secret, and the
// EasyPost live key). A market takes live orders only while that same set
// is installed: replacing a key or account closes it until an admin
// activates it again - credentials never open anything by themselves.
export const CH_PILOT_LIVE_CREDENTIALS_SETTING = 'digitisation.chPilot.liveCredentials';

export function liveCredentialFingerprint(parts: { stripeKey: string | null; accountId: string | null; webhookSecret: string | null; easypostKey: string | null }): string | null {
  if (!parts.stripeKey || !keyIsLive(parts.stripeKey) || !parts.accountId || !parts.webhookSecret || !parts.easypostKey) return null;
  return createHash('sha256').update([parts.stripeKey, parts.accountId, parts.webhookSecret, parts.easypostKey].join('\n')).digest('hex').slice(0, 32);
}

export async function currentLiveFingerprint(prisma: any, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const easypost = await logisticsApiKey(prisma, 'EASYPOST', 'LIVE').catch(() => null);
  return liveCredentialFingerprint({
    stripeKey: merchantSecretKey('APOLLON_CH', env),
    accountId: merchantAccountId('APOLLON_CH', env),
    webhookSecret: merchantWebhookSecret('APOLLON_CH', env),
    easypostKey: easypost?.apiKey ?? null,
  });
}

export async function liveActivationFingerprints(prisma: SettingsDb): Promise<Record<string, string>> {
  const row = await prisma.adminSetting.findUnique({ where: { key: CH_PILOT_LIVE_CREDENTIALS_SETTING } });
  try {
    const map = JSON.parse(row?.value ?? '{}');
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  } catch {
    return {};
  }
}

// The activated markets whose activation matches the credentials installed now.
export async function apollonActiveLiveMarkets(prisma: any, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const live = await apollonLiveMarkets(prisma);
  if (!live.length) return [];
  const current = await currentLiveFingerprint(prisma, env);
  if (!current) return [];
  const recorded = await liveActivationFingerprints(prisma);
  return live.filter((market) => recorded[market] === current);
}

export type SellerRouting = {
  pilotEnabled: boolean;
  pilotMarkets: string[];
  liveMarkets: string[];
  // Mode of Apollon's installed key (null = no key): decides only whether
  // an order can be taken, never who sells it.
  apollonKeyLive: boolean | null;
  isAdmin: boolean;
  marketCurrency?: string;
  marketName?: string;
};

export function merchantForNewOrder(country: string, currency: string, ctx: SellerRouting): { merchant: Merchant | null; problem: string | null; mode: SellerMode | null } {
  if (country !== PILOT_COUNTRY && !ctx.pilotMarkets.includes(country)) return { merchant: MERCHANTS.LLC, problem: null, mode: null };
  const closed = (problem: string) => ({ merchant: null, problem, mode: null });
  const notOpen = country === PILOT_COUNTRY ? 'Orders from Switzerland are not open yet.' : `Orders from ${ctx.marketName ?? country} are not open yet.`;
  if (!ctx.pilotEnabled) return closed(notOpen);
  if (ctx.marketCurrency && currency !== ctx.marketCurrency) {
    return closed(country === PILOT_COUNTRY ? 'Swiss orders are paid in CHF.' : `Orders from ${ctx.marketName ?? country} are paid in ${ctx.marketCurrency}.`);
  }
  if (ctx.apollonKeyLive === true && ctx.liveMarkets.includes(country)) return { merchant: MERCHANTS.APOLLON_CH, problem: null, mode: 'LIVE' };
  if (ctx.apollonKeyLive === false && ctx.isAdmin) return { merchant: MERCHANTS.APOLLON_CH, problem: null, mode: 'TEST' };
  return closed(notOpen);
}

// The mode of Apollon's installed key, null without one.
export function apollonKeyMode(env: NodeJS.ProcessEnv = process.env): SellerMode | null {
  const key = merchantSecretKey('APOLLON_CH', env);
  return key ? (keyIsLive(key) ? 'LIVE' : 'TEST') : null;
}

// ── Stripe per merchant ─────────────────────────────────────────────────────
// Shared account: the Stripe account behind STRIPE_SECRET_KEY belongs to
// Apollon Care AG (decided 2026-12-13: it is labelled mymusic.coach and
// takes every payment of the site). With STRIPE_APOLLON_CH_SHARED_ACCOUNT=
// "true", Apollon's orders use that key and its webhook endpoint
// (/webhooks/stripe) instead of a separate account. STRIPE_APOLLON_CH_
// ACCOUNT_ID stays required: the shared key must belong to that account
// (verifyMerchantAccount), so the setting cannot point Apollon's sales at
// someone else's account. Without the flag the separate-account rules hold
// (a pilot key equal to the shared key counts as not configured).
export function apollonSharesAccount(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STRIPE_APOLLON_CH_SHARED_ACCOUNT?.trim() === 'true';
}

const unavailable = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'SERVICE_UNAVAILABLE' } });
};

export function merchantSecretKey(code: MerchantCode, env: NodeJS.ProcessEnv = process.env): string | null {
  if (code === 'APOLLON_CH' && apollonSharesAccount(env)) return env.STRIPE_SECRET_KEY?.trim() || null;
  const key = env[MERCHANTS[code].secretKeyEnv]?.trim() || null;
  if (!key) return null;
  // The pilot account must never be the shared LLC account.
  if (code !== 'LLC' && key === env.STRIPE_SECRET_KEY?.trim()) return null;
  return key;
}

export function merchantWebhookSecret(code: MerchantCode, env: NodeJS.ProcessEnv = process.env): string | null {
  if (code === 'APOLLON_CH' && apollonSharesAccount(env)) return env.STRIPE_WEBHOOK_SECRET?.trim() || null;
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

export function keyMode(key: string): SellerMode {
  return keyIsLive(key) ? 'LIVE' : 'TEST';
}

// The key of a seller for one Stripe mode: the active key if it is in
// that mode, else the seller's extra key for that mode. Apollon never gets
// one of the LLC's keys.
export function merchantKeyForMode(code: MerchantCode, mode: SellerMode, env: NodeJS.ProcessEnv = process.env): string | null {
  if (code === 'APOLLON_CH' && apollonSharesAccount(env)) return merchantKeyForMode('LLC', mode, env);
  const active = code === 'LLC' ? env.STRIPE_SECRET_KEY?.trim() || null : merchantSecretKey(code, env);
  if (active && keyMode(active) === mode) return active;
  const extra = env[MERCHANTS[code].modeKeyEnv[mode]]?.trim() || null;
  if (!extra || keyMode(extra) !== mode) return null;
  if (code !== 'LLC' && [env.STRIPE_SECRET_KEY, env.STRIPE_TEST_SECRET_KEY, env.STRIPE_LIVE_SECRET_KEY].some((llc) => llc?.trim() === extra)) return null;
  return extra;
}

// Every webhook secret of a seller (active, test, live): an event is
// accepted when one of them verifies it; the session is then checked
// against the mode its order was sold in.
export function merchantWebhookSecrets(code: MerchantCode, env: NodeJS.ProcessEnv = process.env): string[] {
  if (code === 'APOLLON_CH' && apollonSharesAccount(env)) return merchantWebhookSecrets('LLC', env);
  const names = [MERCHANTS[code].webhookSecretEnv, MERCHANTS[code].modeWebhookSecretEnv.TEST, MERCHANTS[code].modeWebhookSecretEnv.LIVE];
  const llcSecrets = [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_TEST_WEBHOOK_SECRET, env.STRIPE_LIVE_WEBHOOK_SECRET].map((value) => value?.trim()).filter(Boolean);
  return [...new Set(names.map((name) => env[name]?.trim()).filter((value): value is string => Boolean(value)))].filter((secret) => code === 'LLC' || !llcSecrets.includes(secret));
}

// The Stripe mode an existing order was sold in (null: before modes were
// recorded - the active key, as then).
export function orderSellerMode(order: { quote?: unknown }): SellerMode | null {
  const mode = (order.quote as any)?.sellerMode;
  return mode === 'LIVE' || mode === 'TEST' ? mode : null;
}

// Overridable in tests (no real Stripe calls there): `create` builds a
// client for a key. The LLC's active key delegates to the existing
// resolvers/digitisationOrders.ts stripeProvider so its behaviour stays.
export const merchantStripeProvider = {
  llc: null as null | (() => Stripe),
  create: (key: string): Stripe => new Stripe(key),
  get(code: MerchantCode, mode: SellerMode | null = null): Stripe {
    // A shared account is the LLC's client: same key, same account.
    if (code === 'APOLLON_CH' && apollonSharesAccount()) code = 'LLC';
    if (code === 'LLC') {
      const active = process.env.STRIPE_SECRET_KEY?.trim();
      if (!mode || (active && keyMode(active) === mode)) {
        if (this.llc) return this.llc();
        if (!active) unavailable('Online payment is not configured.');
        return this.create(active!);
      }
      const key = merchantKeyForMode('LLC', mode);
      if (!key) unavailable(`No ${mode.toLowerCase()} Stripe key is configured for this order's payment.`);
      return this.create(key!);
    }
    const key = mode ? merchantKeyForMode(code, mode) : merchantSecretKey(code);
    if (!key) unavailable(mode ? `Apollon Care AG's ${mode.toLowerCase()} Stripe key is not configured.` : 'Payment for Swiss orders is not configured.');
    return this.create(key!);
  },
};

export function stripeForMerchant(code: MerchantCode, mode: SellerMode | null = null): Stripe {
  return merchantStripeProvider.get(code, mode);
}

// The account and mode that took an order's payment: refunds, late-payment
// refunds, session look-ups and expiry always go there.
export function stripeForOrder(order: { merchant?: string | null; quote?: unknown }): Stripe {
  return stripeForMerchant(merchantOf(order.merchant).code, orderSellerMode(order));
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

// Why the customer sees Apollon Care AG on the receipt (decided
// 2026-12-13): mymusic.coach is a brand of the LLC, and Apollon Care AG
// handles its payments and logistics. Shown at checkout, on the order
// page, in the order e-mails and on Stripe's payment page whenever an
// LLC order is paid into Apollon's (shared) Stripe account. Apollon's own
// pilot orders name Apollon as the seller already: no note.
export const PAYMENT_INTERMEDIARY_NOTE =
  'mymusic.coach is a brand of Bruneau Music & Media Group LLC. Payments and shipping are handled for it by Apollon Care AG (Switzerland), which is why Apollon Care AG appears on your receipt.';

export function paymentNote(merchant: Pick<Merchant, 'code'>, env: NodeJS.ProcessEnv = process.env): string | null {
  return merchant.code === 'LLC' && apollonSharesAccount(env) ? PAYMENT_INTERMEDIARY_NOTE : null;
}

// What the order page and checkout show: the storefront, the legal seller
// and the version of the seller's terms that applies.
export function sellerInfo(merchant: Merchant, policies: Array<{ id: string; kind: string; version: number; title?: string | null }>, deliveryMethod: string = NEW_ORDER_DELIVERY) {
  const terms = policies.find((doc) => doc.kind === merchant.termsKind) ?? null;
  return {
    code: merchant.code,
    storefront: 'mymusic.coach',
    legalName: merchant.legalName,
    country: merchant.country,
    sellerLine: merchant.sellerLine,
    paymentNote: paymentNote(merchant),
    deliveryMethod,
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
