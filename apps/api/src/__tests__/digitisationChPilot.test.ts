import { PassThrough } from 'node:stream';
import { crc32 } from 'node:zlib';
import {
  MERCHANTS,
  checkDigitisationSession,
  apollonSharesAccount,
  paymentNote,
  keyIsLive,
  liveCredentialFingerprint,
  merchantForNewOrder,
  merchantKeyForMode,
  merchantOf,
  merchantWebhookSecrets,
  orderSellerMode,
  merchantSecretKey,
  merchantWebhookSecret,
  sellerInfo,
} from '../lib/digitisationMerchants';
import { orderStatusAfterTracking } from '../lib/digitisationShipping';
import { legModeProblem, matchesRoute } from '../lib/digitisationDropOff';
import { checkoutTotals } from '../lib/digitisationOrders';
import { DEFAULT_RULES, computeQuote, priceTable } from '../lib/digitisationPricing';
import { linkToken, verifyLinkToken } from '../lib/signedLinks';
import { writeZip, zipSafeName } from '../lib/zipStream';
import { digitisationOrderMail } from '../lib/digitisationMail';

// Swiss pilot (docs/plans/digitisation-service.md, "Swiss pilot"): pure parts.

describe('Swiss pilot: who sells the order', () => {
  const ctx = (extra: Record<string, unknown> = {}) => ({ pilotEnabled: true, pilotMarkets: ['CH'], liveMarkets: [] as string[], apollonKeyLive: false as boolean | null, isAdmin: false, marketCurrency: 'CHF', marketName: 'Switzerland', ...extra });

  it('sells Swiss orders as Apollon: admin test orders on the TEST key, live only after explicit activation', () => {
    expect(merchantForNewOrder('CH', 'CHF', ctx({ isAdmin: true }))).toEqual({ merchant: MERCHANTS.APOLLON_CH, problem: null, mode: 'TEST' });
    // The public: closed until Switzerland is activated, whatever key is installed.
    for (const apollonKeyLive of [false, true, null]) {
      expect(merchantForNewOrder('CH', 'CHF', ctx({ apollonKeyLive }))).toEqual({ merchant: null, problem: 'Orders from Switzerland are not open yet.', mode: null });
    }
    // Activated but with a TEST key: still closed to the public (no real payment possible).
    expect(merchantForNewOrder('CH', 'CHF', ctx({ liveMarkets: ['CH'] })).merchant).toBeNull();
    expect(merchantForNewOrder('CH', 'CHF', ctx({ liveMarkets: ['CH'], apollonKeyLive: true }))).toEqual({ merchant: MERCHANTS.APOLLON_CH, problem: null, mode: 'LIVE' });
    // Admins get no live order before activation either.
    expect(merchantForNewOrder('CH', 'CHF', ctx({ isAdmin: true, apollonKeyLive: true })).merchant).toBeNull();
    // Off: no Swiss orders at all - never a fallback to the LLC.
    expect(merchantForNewOrder('CH', 'CHF', ctx({ pilotEnabled: false, isAdmin: true }))).toEqual({ merchant: null, problem: 'Orders from Switzerland are not open yet.', mode: null });
    expect(merchantForNewOrder('CH', 'EUR', ctx({ isAdmin: true })).problem).toBe('Swiss orders are paid in CHF.');
  });

  it('lets settings, never the key, decide who sells DE, FR, GB and US', () => {
    const currency: Record<string, string> = { DE: 'EUR', FR: 'EUR', GB: 'GBP', US: 'USD' };
    for (const country of ['DE', 'FR', 'GB', 'US']) {
      const market = (extra: Record<string, unknown> = {}) => ctx({ pilotMarkets: ['CH', country], marketCurrency: currency[country], marketName: country, ...extra });
      // Not listed: the LLC, pilot on or off, whatever key.
      for (const apollonKeyLive of [false, true, null]) {
        expect(merchantForNewOrder(country, currency[country], ctx({ apollonKeyLive, marketCurrency: currency[country] })).merchant?.code).toBe('LLC');
        expect(merchantForNewOrder(country, currency[country], ctx({ pilotEnabled: false, apollonKeyLive })).merchant?.code).toBe('LLC');
      }
      // Listed: Apollon's - admin test orders on the TEST key, otherwise closed. Never the LLC.
      expect(merchantForNewOrder(country, currency[country], market({ isAdmin: true }))).toMatchObject({ mode: 'TEST', merchant: { code: 'APOLLON_CH' } });
      for (const extra of [{}, { apollonKeyLive: true }, { apollonKeyLive: null }, { isAdmin: true, apollonKeyLive: true }, { pilotEnabled: false, isAdmin: true }]) {
        expect(merchantForNewOrder(country, currency[country], market(extra))).toEqual({ merchant: null, problem: `Orders from ${country} are not open yet.`, mode: null });
      }
      expect(merchantForNewOrder(country, currency[country], market({ liveMarkets: [country], apollonKeyLive: true }))).toMatchObject({ mode: 'LIVE', merchant: { code: 'APOLLON_CH' } });
      expect(merchantForNewOrder(country, 'CHF', market({ isAdmin: true })).problem).toBe(`Orders from ${country} are paid in ${currency[country]}.`);
    }
  });

  it('picks refund credentials by the seller and Stripe mode of the order, not the installed key', () => {
    const env = { STRIPE_SECRET_KEY: 'sk_live_llc', STRIPE_TEST_SECRET_KEY: 'sk_test_llc', STRIPE_APOLLON_CH_SECRET_KEY: 'sk_live_apollon', STRIPE_APOLLON_CH_TEST_SECRET_KEY: 'sk_test_apollon' } as any;
    expect(merchantKeyForMode('APOLLON_CH', 'LIVE', env)).toBe('sk_live_apollon');
    expect(merchantKeyForMode('APOLLON_CH', 'TEST', env)).toBe('sk_test_apollon');
    expect(merchantKeyForMode('LLC', 'TEST', env)).toBe('sk_test_llc');
    // A key in the wrong mode, or one of the LLC's, is never used for Apollon.
    expect(merchantKeyForMode('APOLLON_CH', 'TEST', { ...env, STRIPE_APOLLON_CH_TEST_SECRET_KEY: 'sk_live_other' })).toBeNull();
    expect(merchantKeyForMode('APOLLON_CH', 'TEST', { ...env, STRIPE_APOLLON_CH_TEST_SECRET_KEY: 'sk_test_llc' })).toBeNull();
    expect(merchantKeyForMode('APOLLON_CH', 'TEST', { STRIPE_APOLLON_CH_SECRET_KEY: 'sk_live_apollon' } as any)).toBeNull();
    // Webhook secrets: active, test and live endpoints - never the LLC's.
    expect(merchantWebhookSecrets('APOLLON_CH', { STRIPE_WEBHOOK_SECRET: 'whsec_llc', STRIPE_APOLLON_CH_WEBHOOK_SECRET: 'whsec_live', STRIPE_APOLLON_CH_TEST_WEBHOOK_SECRET: 'whsec_test', STRIPE_APOLLON_CH_LIVE_WEBHOOK_SECRET: 'whsec_live' } as any)).toEqual(['whsec_live', 'whsec_test']);
    expect(merchantWebhookSecrets('APOLLON_CH', { STRIPE_WEBHOOK_SECRET: 'whsec_llc', STRIPE_APOLLON_CH_TEST_WEBHOOK_SECRET: 'whsec_llc' } as any)).toEqual([]);
    expect(orderSellerMode({ quote: { sellerMode: 'TEST' } })).toBe('TEST');
    expect(orderSellerMode({ quote: {} })).toBeNull();
  });

  it('treats orders and sessions from before the pilot as LLC', () => {
    expect(merchantOf(undefined).code).toBe('LLC');
    expect(merchantOf('SOMETHING').code).toBe('LLC');
    expect(merchantOf('APOLLON_CH').legalName).toBe('Apollon Care AG');
  });

  it('never uses the shared Stripe key or webhook secret for the pilot', () => {
    const env = { STRIPE_SECRET_KEY: 'sk_test_shared', STRIPE_WEBHOOK_SECRET: 'whsec_shared', STRIPE_APOLLON_CH_SECRET_KEY: 'sk_test_shared', STRIPE_APOLLON_CH_WEBHOOK_SECRET: 'whsec_shared' } as any;
    expect(merchantSecretKey('APOLLON_CH', env)).toBeNull();
    expect(merchantWebhookSecret('APOLLON_CH', env)).toBeNull();
    expect(merchantSecretKey('APOLLON_CH', { ...env, STRIPE_APOLLON_CH_SECRET_KEY: 'sk_test_apollon' })).toBe('sk_test_apollon');
    expect(merchantSecretKey('LLC', env)).toBe('sk_test_shared');
    expect(keyIsLive('sk_live_x')).toBe(true);
    expect(keyIsLive('rk_test_x')).toBe(false);
  });

  it('returns the legal seller and the version of its terms', () => {
    const seller = sellerInfo(MERCHANTS.APOLLON_CH, [
      { id: 'p1', kind: 'DIGITISATION_TERMS', version: 3, title: 'LLC terms' },
      { id: 'p2', kind: 'CH_PILOT_TERMS', version: 2, title: 'Swiss terms' },
    ]);
    expect(seller).toMatchObject({ code: 'APOLLON_CH', storefront: 'mymusic.coach', legalName: 'Apollon Care AG', country: 'CH', deliveryMethod: 'DROP_OFF', policyKind: 'CH_PILOT_TERMS', policyId: 'p2', policyVersion: 2 });
    expect(sellerInfo(MERCHANTS.LLC, []).policyVersion).toBeNull();
  });

});

describe('Swiss pilot: checking a paid Checkout Session', () => {
  const order = { id: 'o1', number: 'MMC-D-2026-0001', userId: 'u1', merchant: 'APOLLON_CH', merchantAccountRef: 'acct_apollon' };
  const session = { id: 'cs_1', livemode: false, metadata: { type: 'digitisation', refId: 'o1', userId: 'u1', orderNumber: 'MMC-D-2026-0001', merchant: 'APOLLON_CH' } };
  const ctx = { accountId: 'acct_apollon', keyLive: false };

  it('accepts the right order, account and mode', () => {
    expect(checkDigitisationSession(session, order, 'APOLLON_CH', ctx)).toEqual({ ok: true });
  });

  it('rejects a pilot order paid through the LLC endpoint, and the reverse', () => {
    expect(checkDigitisationSession(session, order, 'LLC').ok).toBe(false);
    const llcOrder = { ...order, merchant: 'LLC', merchantAccountRef: null };
    const llcSession = { ...session, metadata: { ...session.metadata, merchant: undefined as any } };
    expect(checkDigitisationSession(llcSession, llcOrder, 'LLC')).toEqual({ ok: true });
    expect(checkDigitisationSession(llcSession, llcOrder, 'APOLLON_CH', ctx).ok).toBe(false);
  });

  it('rejects mismatched metadata, customers, accounts and modes', () => {
    expect(checkDigitisationSession({ ...session, metadata: { ...session.metadata, merchant: 'LLC' } }, order, 'APOLLON_CH', ctx).ok).toBe(false);
    expect(checkDigitisationSession({ ...session, metadata: { ...session.metadata, userId: 'u2' } }, order, 'APOLLON_CH', ctx).ok).toBe(false);
    expect(checkDigitisationSession({ ...session, metadata: { ...session.metadata, refId: 'o2' } }, order, 'APOLLON_CH', ctx).ok).toBe(false);
    expect(checkDigitisationSession({ ...session, metadata: { ...session.metadata, orderNumber: 'MMC-D-2026-0002' } }, order, 'APOLLON_CH', ctx).ok).toBe(false);
    expect(checkDigitisationSession(session, { ...order, merchantAccountRef: 'acct_other' }, 'APOLLON_CH', ctx).ok).toBe(false);
    expect(checkDigitisationSession(session, order, 'APOLLON_CH', { ...ctx, eventAccount: 'acct_connected' }).ok).toBe(false);
    expect(checkDigitisationSession({ ...session, livemode: true }, order, 'APOLLON_CH', ctx).ok).toBe(false);
  });
});

describe('Drop-off: tracking and totals', () => {
  it('moves a drop-off order along on tracking, never through PICKUP_BOOKED', () => {
    expect(orderStatusAfterTracking('INBOUND', 'IN_TRANSIT', 'LABEL_READY')).toBe('IN_TRANSIT');
    expect(orderStatusAfterTracking('INBOUND', 'DELIVERED', 'LABEL_READY')).toBe('RECEIVED');
    expect(orderStatusAfterTracking('INBOUND', 'DELIVERED', 'IN_TRANSIT')).toBe('RECEIVED');
    expect(orderStatusAfterTracking('RETURN', 'DELIVERED', 'RETURN_SHIPPED')).toBe('COMPLETED');
    // Unchanged EasyPost behaviour.
    expect(orderStatusAfterTracking('INBOUND', 'IN_TRANSIT', 'PICKUP_BOOKED')).toBe('IN_TRANSIT');
    expect(orderStatusAfterTracking('INBOUND', 'IN_TRANSIT', 'PAID')).toBeNull();
  });

  it('prices drop-off shipping and skips the return leg for donate/dispose', () => {
    const table = priceTable([
      { sku: 'CASSETTE', currency: 'CHF', amountCents: 3400 },
      { sku: 'HANDLING', currency: 'CHF', amountCents: 1400 },
    ]);
    const quote = computeQuote({ country: 'CH', lines: [{ sku: 'CASSETTE', quantity: 2 }] } as any, table, DEFAULT_RULES);
    const shipping = { inbound: { amountCents: 1200, label: 'Swiss Post PostPac Priority' }, ret: { amountCents: 1100, label: 'Swiss Post PostPac Priority' } };
    const back = checkoutTotals(quote, { labCountry: 'CH', originals: 'RETURN', declaredValueCents: 0, insured: false, rules: DEFAULT_RULES, shipping });
    expect(back.extraLines.map((line) => [line.sku, line.totalCents])).toEqual([['SHIPPING_INBOUND', 1200], ['SHIPPING_RETURN', 1100]]);
    expect(back.extraLines[0].label).toBe('Prepaid label to our studio (Swiss Post PostPac Priority), you drop the parcel off');
    expect(back.shippingEstimated).toBe(false);
    // Import charges for a return the customer did not ask for are dropped.
    const donated = checkoutTotals(quote, { labCountry: 'CH', originals: 'DONATE', declaredValueCents: 0, insured: false, rules: DEFAULT_RULES, shipping: { ...shipping, ret: null }, importCharges: [{ leg: 'RETURN', dutyCents: 500, taxCents: 400, brokerageCents: 1500 }] });
    expect(donated.extraLines.map((line) => line.sku)).toEqual(['SHIPPING_INBOUND']);
    // Duty and tax on one line, brokerage on another; a zero part adds no line.
    const split = checkoutTotals(quote, { labCountry: 'CH', originals: 'RETURN', declaredValueCents: 0, insured: false, rules: DEFAULT_RULES, shipping, importCharges: [{ leg: 'INBOUND', dutyCents: 0, taxCents: 810, brokerageCents: 1500 }, { leg: 'RETURN', dutyCents: 0, taxCents: 0, brokerageCents: 900 }] });
    expect(split.extraLines.map((line) => [line.sku, line.totalCents])).toEqual([['SHIPPING_INBOUND', 1200], ['SHIPPING_RETURN', 1100], ['IMPORT_CHARGES', 810], ['IMPORT_BROKERAGE', 1500], ['IMPORT_BROKERAGE_RETURN', 900]]);
  });
});

describe('Swiss pilot: signed links and the ZIP', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = 'test-secret';
  });

  it('signs a link for one order only, and lets it expire', () => {
    const now = Date.UTC(2027, 0, 1);
    const token = linkToken('order-zip', 'order-a', now);
    expect(verifyLinkToken('order-zip', 'order-a', token, now)).toBe(true);
    expect(verifyLinkToken('order-zip', 'order-b', token, now)).toBe(false);
    expect(verifyLinkToken('order-zip', 'order-a', `${token}x`, now)).toBe(false);
    expect(verifyLinkToken('order-zip', 'order-a', token, now + 7 * 3600_000)).toBe(false);
    expect(verifyLinkToken('order-zip', 'order-a', undefined, now)).toBe(false);
  });

  it('keeps archive names inside the archive', () => {
    expect(zipSafeName('../../etc/passwd')).toBe('_/_/etc/passwd');
    expect(zipSafeName('/abs/a:b*c.flac')).toBe('abs/a_b_c.flac');
  });

  it('writes a valid ZIP64 archive that any reader can list and check', async () => {
    const files = [
      { name: 'MMC-D-2026-0001/01 Tape 1/01 Side A.flac', data: Buffer.from('fLaC side A '.repeat(1000)) },
      { name: 'MMC-D-2026-0001/01 Tape 1/01 Side A.flac', data: Buffer.from('duplicate name') },
      { name: 'MMC-D-2026-0001/02 Café/01 Track.mp3', data: Buffer.alloc(0) },
    ];
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (chunk) => chunks.push(chunk));
    const result = await writeZip(out, files.map((file) => ({ name: file.name, open: async () => { const s = new PassThrough(); s.end(file.data); return s; } })));
    out.end();
    const zip = Buffer.concat(chunks);
    expect(result).toEqual({ files: 3, bytes: zip.length });

    // Read it back the way unzip does: EOCD -> ZIP64 locator -> central directory -> local data.
    const eocd = zip.length - 22;
    expect(zip.readUInt32LE(eocd)).toBe(0x06054b50);
    const zip64 = Number(zip.readBigUInt64LE(eocd - 20 + 8));
    expect(zip.readUInt32LE(zip64)).toBe(0x06064b50);
    const count = Number(zip.readBigUInt64LE(zip64 + 32));
    let at = Number(zip.readBigUInt64LE(zip64 + 48));
    const names: string[] = [];
    for (let i = 0; i < count; i++) {
      expect(zip.readUInt32LE(at)).toBe(0x02014b50);
      const crc = zip.readUInt32LE(at + 16);
      const nameLength = zip.readUInt16LE(at + 28);
      const extraLength = zip.readUInt16LE(at + 30);
      const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
      const extra = at + 46 + nameLength;
      expect(zip.readUInt16LE(extra)).toBe(0x0001);
      const size = Number(zip.readBigUInt64LE(extra + 4));
      const offset = Number(zip.readBigUInt64LE(extra + 20));
      expect(zip.readUInt32LE(offset)).toBe(0x04034b50);
      const dataStart = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
      const data = zip.subarray(dataStart, dataStart + size);
      expect(crc32(data) >>> 0).toBe(crc);
      names.push(name);
      at = extra + extraLength;
    }
    expect(names).toEqual(['MMC-D-2026-0001/01 Tape 1/01 Side A.flac', 'MMC-D-2026-0001/01 Tape 1/01 Side A (2).flac', 'MMC-D-2026-0001/02 Café/01 Track.mp3']);
  });
});

describe('Swiss pilot: e-mails name the seller', () => {
  const prisma = { adminSetting: { findUnique: async () => null } };
  const order = { number: 'MMC-D-2027-0001', status: 'PAID', currency: 'CHF', totalCents: 9600, lines: [] };

  it('says Apollon Care AG for a pilot order and the LLC otherwise', async () => {
    const pilot = await digitisationOrderMail(prisma, 'PILOT_ORDER_CONFIRMED', { ...order, merchant: 'APOLLON_CH' }, { name: 'Ada' }, 'https://mymusic.coach');
    expect(pilot.html).toContain('Apollon Care AG (Switzerland)');
    expect(pilot.html).not.toContain('Bruneau');
    expect(pilot.html).toContain('prepaid shipping label');
    const llc = await digitisationOrderMail(prisma, 'ORDER_CONFIRMED', order, { name: 'Ada' }, 'https://mymusic.coach');
    expect(llc.html).toContain('Bruneau Music &amp; Media Group LLC (Texas, US)');
  });
});

describe('Price, payment and label bound together', () => {
  it('requires the EasyPost mode of every leg to match the Stripe mode of the order', () => {
    expect(legModeProblem('LIVE', 'LIVE')).toBeNull();
    expect(legModeProblem('TEST', 'TEST')).toBeNull();
    expect(legModeProblem('TEST', 'LIVE')).toMatch(/test mode, the payment is in live mode/);
    expect(legModeProblem('LIVE', 'TEST')).toMatch(/live mode, the payment is in test mode/);
    expect(legModeProblem(undefined, 'LIVE')).not.toBeNull();
    expect(legModeProblem('LIVE', null)).toMatch(/unknown/);
  });

  it('never attributes a rate without a named carrier account to the route', () => {
    const route = { carrier: 'UPS', service: 'Standard', carrierAccountIds: ['ca_ups_apollon'] };
    expect(matchesRoute({ id: 'r1', carrier: 'UPS', service: 'Standard', rate: '10.00', currency: 'CHF', carrier_account_id: 'ca_ups_apollon' } as any, route)).toBe(true);
    expect(matchesRoute({ id: 'r2', carrier: 'UPS', service: 'Standard', rate: '10.00', currency: 'CHF' } as any, route)).toBe(false);
    expect(matchesRoute({ id: 'r3', carrier: 'UPS', service: 'Standard', rate: '10.00', currency: 'CHF', carrier_account_id: 'ca_other' } as any, route)).toBe(false);
    expect(matchesRoute({ id: 'r4', carrier: 'UPS', service: 'Expedited', rate: '9.00', currency: 'CHF', carrier_account_id: 'ca_ups_apollon' } as any, route)).toBe(false);
  });

  it('binds live activation to the exact live credentials', () => {
    const parts = { stripeKey: 'sk_live_apollon', accountId: 'acct_apollon', webhookSecret: 'whsec_live', easypostKey: 'EZAK_live' };
    const print = liveCredentialFingerprint(parts);
    expect(print).toMatch(/^[0-9a-f]{32}$/);
    expect(print).not.toContain('apollon');
    for (const change of [{ stripeKey: 'sk_live_other' }, { accountId: 'acct_other' }, { webhookSecret: 'whsec_new' }, { easypostKey: 'EZAK_new' }]) {
      expect(liveCredentialFingerprint({ ...parts, ...change })).not.toBe(print);
    }
    // No live key, or anything missing: nothing can be activated.
    expect(liveCredentialFingerprint({ ...parts, stripeKey: 'sk_test_apollon' })).toBeNull();
    for (const missing of ['stripeKey', 'accountId', 'webhookSecret', 'easypostKey']) expect(liveCredentialFingerprint({ ...parts, [missing]: null })).toBeNull();
  });

  it('shows carrier postage as quoted, return postage and import charges on their own lines, no buffer', () => {
    const quote = computeQuote({ country: 'DE', lines: [{ sku: 'CASSETTE', quantity: 2 }] }, priceTable([{ sku: 'CASSETTE', currency: 'EUR', amountCents: 3300 }]), DEFAULT_RULES);
    const totals = checkoutTotals(quote, {
      labCountry: 'CH',
      originals: 'RETURN',
      declaredValueCents: 10000,
      insured: false,
      rules: { ...DEFAULT_RULES, shippingBufferPercent: 5 },
      shipping: {
        inbound: { amountCents: 2105, label: 'UPS Standard', rawCents: 2000, rawCurrency: 'CHF' },
        ret: { amountCents: 2210, label: 'UPS Standard', rawCents: 2100, rawCurrency: 'CHF' },
      },
      importCharges: [{ leg: 'INBOUND', dutyCents: 0, taxCents: 810, brokerageCents: 1500 }],
    });
    const lines = Object.fromEntries(totals.extraLines.map((line) => [line.sku, line]));
    // The quoted amount is passed through unchanged (the 5% rule only applies to estimates).
    expect(lines.SHIPPING_INBOUND).toMatchObject({ totalCents: 2105 });
    expect(lines.SHIPPING_INBOUND.label).toContain('carrier price CHF 20.00 converted at the ECB rate');
    expect(lines.SHIPPING_RETURN).toMatchObject({ totalCents: 2210 });
    expect(lines.SHIPPING_RETURN.label).toMatch(/^Return postage for your originals \(UPS Standard, carrier price CHF 21.00/);
    expect(lines.IMPORT_CHARGES).toMatchObject({ totalCents: 810 });
    expect(lines.IMPORT_BROKERAGE).toMatchObject({ totalCents: 1500 });
  });
});

describe('Apollon on the shared Stripe account', () => {
  const shared = { STRIPE_SECRET_KEY: 'sk_live_site', STRIPE_WEBHOOK_SECRET: 'whsec_site', STRIPE_TEST_SECRET_KEY: 'sk_test_site', STRIPE_APOLLON_CH_ACCOUNT_ID: 'acct_apollon' } as any;

  it('uses the shared key, webhook secret and endpoint only when explicitly configured', () => {
    expect(apollonSharesAccount(shared)).toBe(false);
    // Without the flag the separate-account rule holds: the shared key is not Apollon's.
    expect(merchantSecretKey('APOLLON_CH', shared)).toBeNull();
    expect(merchantWebhookSecret('APOLLON_CH', shared)).toBeNull();
    const env = { ...shared, STRIPE_APOLLON_CH_SHARED_ACCOUNT: 'true' };
    expect(apollonSharesAccount(env)).toBe(true);
    expect(merchantSecretKey('APOLLON_CH', env)).toBe('sk_live_site');
    expect(merchantWebhookSecret('APOLLON_CH', env)).toBe('whsec_site');
    expect(merchantWebhookSecrets('APOLLON_CH', env)).toEqual(merchantWebhookSecrets('LLC', env));
    // Refunds in the order's mode use the shared account's key of that mode.
    expect(merchantKeyForMode('APOLLON_CH', 'LIVE', env)).toBe('sk_live_site');
    expect(merchantKeyForMode('APOLLON_CH', 'TEST', env)).toBe('sk_test_site');
    // A separate Apollon key is ignored while the account is shared.
    expect(merchantSecretKey('APOLLON_CH', { ...env, STRIPE_APOLLON_CH_SECRET_KEY: 'sk_live_other' })).toBe('sk_live_site');
  });

  it('checks Apollon orders on the shared endpoint as Apollon, everything else as before', async () => {
    const { digitisationMerchantOnSharedEndpoint } = await import('../resolvers/payments');
    const before = process.env.STRIPE_APOLLON_CH_SHARED_ACCOUNT;
    try {
      delete process.env.STRIPE_APOLLON_CH_SHARED_ACCOUNT;
      expect(digitisationMerchantOnSharedEndpoint({ metadata: { merchant: 'APOLLON_CH' } })).toBe('LLC');
      process.env.STRIPE_APOLLON_CH_SHARED_ACCOUNT = 'true';
      expect(digitisationMerchantOnSharedEndpoint({ metadata: { merchant: 'APOLLON_CH' } })).toBe('APOLLON_CH');
      expect(digitisationMerchantOnSharedEndpoint({ metadata: { merchant: 'LLC' } })).toBe('LLC');
      expect(digitisationMerchantOnSharedEndpoint({ metadata: {} })).toBe('LLC');
    } finally {
      if (before === undefined) delete process.env.STRIPE_APOLLON_CH_SHARED_ACCOUNT;
      else process.env.STRIPE_APOLLON_CH_SHARED_ACCOUNT = before;
    }
  });

  it('still checks the order account and mode of an Apollon session from the shared endpoint', () => {
    const order = { id: 'o1', number: 'MMC-D-2026-0001', userId: 'u1', merchant: 'APOLLON_CH', merchantAccountRef: 'acct_apollon' };
    const session = { id: 'cs_1', livemode: true, metadata: { type: 'digitisation', refId: 'o1', orderNumber: order.number, userId: 'u1', merchant: 'APOLLON_CH' } };
    expect(checkDigitisationSession(session, order, 'APOLLON_CH', { accountId: 'acct_apollon', keyLive: true })).toEqual({ ok: true });
    expect(checkDigitisationSession(session, order, 'APOLLON_CH', { accountId: 'acct_other', keyLive: true }).ok).toBe(false);
    expect(checkDigitisationSession({ ...session, livemode: false }, order, 'APOLLON_CH', { accountId: 'acct_apollon', keyLive: true }).ok).toBe(false);
  });
});

describe('Why Apollon Care AG is on the receipt', () => {
  it('explains the intermediary on LLC orders paid into the shared Apollon account only', () => {
    const shared = { STRIPE_APOLLON_CH_SHARED_ACCOUNT: 'true' } as any;
    expect(paymentNote(MERCHANTS.LLC, shared)).toBe('mymusic.coach is a brand of Bruneau Music & Media Group LLC. Payments and shipping are handled for it by Apollon Care AG (ACS) in Switzerland.');
    // Apollon's own pilot orders name Apollon as the seller already.
    expect(paymentNote(MERCHANTS.APOLLON_CH, shared)).toBeNull();
    // A separate LLC account: nothing to explain.
    expect(paymentNote(MERCHANTS.LLC, {} as any)).toBeNull();
  });
});
