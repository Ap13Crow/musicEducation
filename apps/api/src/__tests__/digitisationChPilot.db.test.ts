import { PassThrough } from 'node:stream';
import Stripe from 'stripe';

// Swiss pilot and drop-off shipping end to end against a real PostgreSQL
// with every migration applied (docs/plans/digitisation-service.md, "Swiss
// pilot" and "Drop-off shipping"). Stripe, EasyPost and the object store are
// replaced by fakes (fixtures: no live charge, rate or label); webhook
// payloads carry real Stripe / EasyPost signatures. Runs only with
// TEST_DATABASE_URL set, e.g.
//   TEST_DATABASE_URL=postgresql://... npx jest digitisationChPilot.db
// (see the plan's "Verification" for the scratch-database recipe).

const SHA = 'a'.repeat(64);

jest.mock('../lib/libraryRecordings', () => {
  const actual = jest.requireActual('../lib/libraryRecordings');
  return {
    ...actual,
    ingestUploadedTracks: jest.fn(async (_prisma: unknown, _uploader: string, tracks: any[], title: string) =>
      (tracks ?? []).map((track: any, index: number) => ({ label: track.label ?? `${title} ${index + 1}`, sourceUrl: track.fileUrl, contentType: 'audio/flac', durationSeconds: 1800, sha256: SHA, key: `k${index}` })),
    ),
  };
});
// The label job runs when the test says so (in production right after
// payment and every 2 minutes).
jest.mock('../lib/digitisationDropOff', () => ({ ...jest.requireActual('../lib/digitisationDropOff'), kickDropOffLabels: jest.fn() }));
jest.mock('../lib/libraryMediaStore', () => {
  const actual = jest.requireActual('../lib/libraryMediaStore');
  return { ...actual, libraryMediaStoreConfigured: () => true, deleteStoredUpload: async () => undefined };
});

import { PrismaClient } from '@my-music-coach/database';
import { digitisationOrderResolvers, handleDigitisationMerchantWebhook, stripeProvider } from '../resolvers/digitisationOrders';
import { digitisationLabResolvers } from '../resolvers/digitisationLab';
import { digitisationRouteResolvers } from '../resolvers/digitisationRoutes';
import { supportResolvers } from '../resolvers/support';
import { handleStripeWebhook } from '../resolvers/payments';
import { merchantStripeProvider, CH_PILOT_SETTING, clearMerchantAccountCache } from '../lib/digitisationMerchants';
import { runShippingBookings, easypostProvider, handleEasyPostWebhook } from '../lib/digitisationShippingService';
import { runDropOffLabels } from '../lib/digitisationDropOff';
import { EasyPostError, signEasyPostBody } from '../lib/shipping/easypost';
import { fxTable } from '../lib/fxRates';
import { orderZipEntries, zipObjectSource, streamOrderZip } from '../lib/digitisationZip';
import { canViewItem, itemMediaUrl, mediaRequestAllowed, visibleItemWhere } from '../lib/libraryVisibility';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;

const APOLLON_ACCOUNT = 'acct_apollon_test';
const SECRETS = { llc: 'whsec_llc_test', apollon: 'whsec_apollon_test' };
const signer = new Stripe('sk_test_signer');
const EP_WEBHOOK_SECRET = 'ep_whsec_test';

// EasyPost, as far as the drop-off flow uses it: shipments with one rate per
// configured carrier account (plus a cheaper decoy carrier that must never
// be used), re-rating at the current price, buying once per shipment.
type Price = { cents: number; currency: string; account: string } | null;
function fakeEasyPost() {
  const prices: Record<string, Price> = {
    'SwissPost:PostPacPriority': { cents: 1050, currency: 'CHF', account: 'ca_swisspost_apollon' },
    'UPS:Standard': { cents: 3200, currency: 'CHF', account: 'ca_ups_apollon' },
    'UPS:Expedited': { cents: 6400, currency: 'CHF', account: 'ca_ups_apollon' },
  };
  const shipments = new Map<string, any>();
  const calls = { created: [] as any[], buys: [] as string[], reratings: 0 };
  // timeoutAfterBuy: the label is bought but the answer is lost, and the
  // carrier cannot be reached right after either.
  const flags = { timeoutAfterBuy: false, lookupDown: false };
  let n = 0;
  const ratesFor = (input: any) => {
    const list: any[] = [{ id: `rate_decoy_${++n}`, carrier: 'DHLExpress', service: 'ExpressWorldwide', rate: '1.00', currency: 'CHF', delivery_days: 1, carrier_account_id: 'ca_decoy' }];
    for (const [key, price] of Object.entries(prices)) {
      if (!price || (input.carrierAccounts?.length && !input.carrierAccounts.includes(price.account))) continue;
      const [carrier, service] = key.split(':');
      list.push({ id: `rate_${++n}`, carrier, service, rate: (price.cents / 100).toFixed(2), currency: price.currency, delivery_days: 2, carrier_account_id: price.account });
    }
    return list;
  };
  const view = (s: any) => ({
    id: s.id,
    mode: 'test',
    rates: s.rates,
    messages: [],
    selected_rate: s.bought ?? null,
    tracking_code: s.bought ? s.tracking : null,
    postage_label: s.bought ? { label_url: `https://easypost.test/labels/${s.id}.png`, label_pdf_url: `https://easypost.test/labels/${s.id}.pdf` } : null,
    tracker: s.bought ? { id: `trk_${s.id}`, public_url: `https://track.easypost.test/${s.tracking}` } : null,
    insurance: null,
    forms: s.bought && s.input.customs ? [{ form_type: 'commercial_invoice', form_url: `https://easypost.test/forms/${s.id}-ci.pdf` }] : [],
  });
  const client = {
    createShipment: async (input: any) => {
      const s = { id: `shp_${++n}`, input, rates: ratesFor(input), bought: null as any, tracking: '' };
      shipments.set(s.id, s);
      calls.created.push(input);
      return view(s);
    },
    getShipment: async (id: string) => {
      if (flags.lookupDown) {
        flags.lookupDown = false;
        throw new Error('fetch failed');
      }
      return view(shipments.get(id));
    },
    rerateShipment: async (id: string) => {
      const s = shipments.get(id);
      s.rates = ratesFor(s.input);
      calls.reratings++;
      return { rates: s.rates };
    },
    buyShipment: async (id: string, rateId: string) => {
      const s = shipments.get(id);
      if (s.bought) throw new EasyPostError('Postage already exists for this shipment.', 422, 'SHIPMENT.POSTAGE.EXISTS');
      const rate = s.rates.find((entry: any) => entry.id === rateId);
      if (!rate) throw new EasyPostError('Rate not found.', 422, 'SHIPMENT.RATE.NOT_FOUND');
      s.bought = rate;
      s.tracking = `TRK${++n}`;
      calls.buys.push(id);
      if (flags.timeoutAfterBuy) {
        flags.timeoutAfterBuy = false;
        flags.lookupDown = true;
        throw new Error('The operation was aborted due to timeout');
      }
      return view(s);
    },
  };
  return { client, prices, shipments, calls, flags };
}

type Fake = ReturnType<typeof fakeStripe>;
let sequence = 0;
function fakeStripe(name: string, accountId: string) {
  const sessions = new Map<string, any>();
  const calls = { sessions: [] as any[], refunds: [] as any[], expired: [] as string[] };
  return {
    name,
    sessions,
    calls,
    webhooks: signer.webhooks,
    accounts: { retrieveCurrent: async () => ({ id: accountId }) },
    checkout: {
      sessions: {
        create: async (params: any) => {
          const id = `cs_test_${name}_${++sequence}`;
          const amount = params.line_items.reduce((sum: number, line: any) => sum + line.price_data.unit_amount * line.quantity, 0);
          const session = { id, object: 'checkout.session', url: `https://checkout.stripe.test/${id}`, metadata: params.metadata, amount_total: amount, currency: params.line_items[0].price_data.currency, payment_status: 'unpaid', payment_intent: null, livemode: false };
          sessions.set(id, session);
          calls.sessions.push(params);
          return session;
        },
        retrieve: async (id: string) => sessions.get(id),
        expire: async (id: string) => {
          calls.expired.push(id);
        },
      },
    },
    refunds: {
      create: async (params: any, options: any) => {
        calls.refunds.push({ params, options });
        return { id: `re_${++sequence}` };
      },
    },
  };
}

suite('Swiss pilot and drop-off shipping (database)', () => {
  let prisma: PrismaClient;
  let llc: Fake;
  let apollon: Fake;
  const ep = fakeEasyPost();
  const users: Record<string, { id: string; role: string; email: string }> = {};
  const policies: Record<string, string> = {};
  const Q = digitisationOrderResolvers.Query as any;
  const M = digitisationOrderResolvers.Mutation as any;
  const LM = digitisationLabResolvers.Mutation as any;
  const RQ = digitisationRouteResolvers.Query as any;
  const RM = digitisationRouteResolvers.Mutation as any;
  const ctx = (who: string) => ({ prisma, user: users[who] } as any);

  const chAddress = { name: 'Heidi Muster', street1: 'Bahnhofstrasse 1', postalCode: '8001', city: 'Zürich', country: 'CH', phone: '+41 44 123 45 67' };
  const usAddress = { name: 'Ada Lovelace', street1: '1 Main St', postalCode: '10001', city: 'New York', region: 'NY', country: 'US', phone: '+1 212 555 0100' };
  const deAddress = { name: 'Clara Schumann', street1: 'Hauptstrasse 1', postalCode: '10115', city: 'Berlin', country: 'DE', phone: '+49 30 1234567' };
  const chBasket = (originals = 'RETURN') => ({ country: 'CH', lines: [{ sku: 'CASSETTE', quantity: 2 }], originals, declaredValueCents: 0, insured: false });
  const chInput = (originals = 'RETURN') => ({ ...chBasket(originals), pickupAddress: chAddress, acceptedPolicyIds: [policies.CH_PILOT_TERMS, policies.USAGE_STORAGE_POLICY] });

  // Quotes the order's legs, then places it with those quotes.
  async function quote(input: any, who = 'customer') {
    const options = await Q.digitisationShippingOptions(null, { input }, ctx(who));
    return { options, ids: { inboundRateId: options.inbound[0]?.id ?? null, returnRateId: options.returnOptions[0]?.id ?? null } };
  }
  async function place(input: any, who = 'customer') {
    const { ids } = await quote(input, who);
    return M.createDigitisationOrder(null, { input: { ...input, ...ids } }, ctx(who));
  }
  async function pay(fake: Fake, number: string, secret: string) {
    const event = paidEvent(fake, sessionOf(fake, number), secret);
    return secret === SECRETS.llc ? handleStripeWebhook(prisma, event.body, event.signature) : handleDigitisationMerchantWebhook(prisma, event.body, event.signature);
  }
  async function track(shipmentId: string, trackingCode: string, status: string, message: string) {
    const payload = JSON.stringify({ description: 'tracker.updated', result: { object: 'Tracker', shipment_id: shipmentId, tracking_code: trackingCode, status, public_url: `https://track.easypost.test/${trackingCode}`, tracking_details: [{ datetime: new Date().toISOString(), message, tracking_location: { city: 'Zürich', country: 'CH' } }] } });
    return handleEasyPostWebhook(prisma, Buffer.from(payload), signEasyPostBody(payload, EP_WEBHOOK_SECRET));
  }

  // A paid checkout.session.completed event, signed for the given endpoint.
  function paidEvent(fake: Fake, sessionId: string, secret: string, overrides: { amount?: number; account?: string } = {}) {
    const session = fake.sessions.get(sessionId);
    session.payment_status = 'paid';
    session.payment_intent = `pi_${sessionId}`;
    if (overrides.amount != null) session.amount_total = overrides.amount;
    const event = { id: `evt_${++sequence}`, object: 'event', type: 'checkout.session.completed', livemode: false, ...(overrides.account ? { account: overrides.account } : {}), data: { object: session } };
    const payload = JSON.stringify(event);
    return { body: Buffer.from(payload), signature: signer.webhooks.generateTestHeaderString({ payload, secret }) };
  }

  const order = (number: string) => prisma.digitisationOrder.findUniqueOrThrow({ where: { number }, include: { events: true, shipments: true, lines: true } });
  const sessionOf = (fake: Fake, number: string) => [...fake.sessions.values()].filter((s) => s.metadata.orderNumber === number).pop().id as string;
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  // The operator's live checks, as fixtures: what the evidence of a passed
  // check looks like. Real live checks are run separately, with approval.
  async function passChecks(market: string, direction: string, amountCents: number, currency: string) {
    const at = { market, direction };
    await RM.recordDigitisationRouteCheck(null, { ...at, check: 'RATE', input: { mode: 'LIVE', amountCents, portalAmountCents: amountCents, currency } }, ctx('admin'));
    await RM.recordDigitisationRouteCheck(null, { ...at, check: 'LABEL', input: { mode: 'LIVE', trackingCode: `FIXTURE-${market}`, printable: true } }, ctx('admin'));
    if (direction === 'INBOUND') {
      await RM.recordDigitisationRouteCheck(null, { ...at, check: 'DROPOFF', input: { mode: 'LIVE', trackingCode: `FIXTURE-${market}`, location: 'Fixture drop-off point', accepted: true, firstScanAt: new Date().toISOString() } }, ctx('admin'));
    }
    return RM.setDigitisationRouteEnabled(null, { ...at, enabled: true }, ctx('admin'));
  }
  const swissPost = { carrierAccountIds: ['ca_swisspost_apollon'], carrier: 'SwissPost', service: 'PostPacPriority', rateCurrency: 'CHF', dropOff: { carrierName: 'Swiss Post', url: 'https://places.post.ch/?q={postalCode}' } };
  const upsImport = {
    carrierAccountIds: ['ca_ups_apollon'],
    carrier: 'UPS',
    service: 'Standard',
    rateCurrency: 'CHF',
    providerOptions: '{"incoterm":"DAP"}',
    customsProcedure: 'Temporary importation for processing (inward processing), DAP',
    importChargesPayer: 'CUSTOMER_AT_CHECKOUT',
    importCharges: '{"taxPercent":8.1,"brokerageCents":1500,"currency":"CHF"}',
    dropOff: { carrierName: 'UPS', url: 'https://www.ups.com/dropoff/?loc=en_DE&postal={postalCode}' },
  };

  beforeAll(async () => {
    Object.assign(process.env, {
      JWT_SECRET: 'jwt-test',
      FRONTEND_URL: 'https://mymusic.test',
      STRIPE_SECRET_KEY: 'sk_test_llc_shared',
      STRIPE_WEBHOOK_SECRET: SECRETS.llc,
      STRIPE_APOLLON_CH_SECRET_KEY: 'sk_test_apollon',
      STRIPE_APOLLON_CH_WEBHOOK_SECRET: SECRETS.apollon,
      STRIPE_APOLLON_CH_ACCOUNT_ID: APOLLON_ACCOUNT,
      EASYPOST_TEST_API_KEY: 'EZTK_fixture',
      EASYPOST_WEBHOOK_SECRET: EP_WEBHOOK_SECRET,
    });
    // Fixed exchange rates (the fallback table), no network.
    await fxTable((async () => {
      throw new Error('offline');
    }) as any);
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    llc = fakeStripe('llc', 'acct_llc');
    apollon = fakeStripe('apollon', APOLLON_ACCOUNT);
    stripeProvider.get = () => llc as any;
    merchantStripeProvider.get = (code: string) => (code === 'LLC' ? (llc as any) : (apollon as any));
    easypostProvider.client = () => ep.client as any;
    zipObjectSource.open = async () => {
      const stream = new PassThrough();
      stream.end(Buffer.from('fLaC master bytes'));
      return stream;
    };

    for (const [key, role] of [['customer', 'STUDENT'], ['other', 'STUDENT'], ['admin', 'ADMIN']] as const) {
      const row = await prisma.user.create({ data: { email: `${key}@pilot.test`, role } as any });
      users[key] = { id: row.id, role, email: row.email };
    }
    const published = new Date(Date.now() - 60_000);
    for (const kind of ['DIGITISATION_TERMS', 'USAGE_STORAGE_POLICY', 'CH_PILOT_TERMS']) {
      const doc = await prisma.policyDocument.create({ data: { kind, version: kind === 'CH_PILOT_TERMS' ? 2 : 1, title: `${kind} title`, body: 'Text', publishedAt: published, effectiveAt: published } });
      policies[kind] = doc.id;
    }
    const lab = { enabled: true, legalName: 'Apollon Care AG', street1: 'Laborweg 1', postalCode: '8005', city: 'Zürich', phone: '+41 44 000 00 00', email: 'lab@pilot.test' };
    await prisma.digitisationLab.update({ where: { code: 'CH' }, data: { ...lab, routingCountries: ['US', 'FR', 'DE', 'GB', 'CH'] } });
    await prisma.adminSetting.create({ data: { key: 'digitisation.enabled', value: 'true' } });
    await prisma.libraryMediaObject.create({ data: { sha256: SHA, contentType: 'audio/flac', size: 17 } });
  });

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await prisma?.$disconnect();
  });

  // ── Routes: off until checked ─────────────────────────────────────────────
  it('starts with all five markets off in both directions, all to the Swiss lab', async () => {
    const routes = await RQ.digitisationRoutes(null, {}, ctx('admin'));
    expect(routes.map((r: any) => `${r.market}-${r.direction}-${r.labCode}-${r.enabled}`).sort()).toEqual([
      'CH-INBOUND-CH-false', 'CH-RETURN-CH-false', 'DE-INBOUND-CH-false', 'DE-RETURN-CH-false', 'FR-INBOUND-CH-false',
      'FR-RETURN-CH-false', 'GB-INBOUND-CH-false', 'GB-RETURN-CH-false', 'US-INBOUND-CH-false', 'US-RETURN-CH-false',
    ]);
    await expect(RQ.digitisationRoutes(null, {}, ctx('customer'))).rejects.toThrow();
  });

  it('switches a route on only after its live checks, and off again when it is reconfigured', async () => {
    await RM.updateDigitisationRoute(null, { market: 'CH', direction: 'INBOUND', input: swissPost }, ctx('admin'));
    await expect(RM.setDigitisationRouteEnabled(null, { market: 'CH', direction: 'INBOUND', enabled: true }, ctx('admin'))).rejects.toThrow('RATE check has not been run');
    // A check run against the TEST key does not count.
    await RM.recordDigitisationRouteCheck(null, { market: 'CH', direction: 'INBOUND', check: 'RATE', input: { mode: 'TEST', amountCents: 1050, portalAmountCents: 1050, currency: 'CHF' } }, ctx('admin'));
    await expect(RM.setDigitisationRouteEnabled(null, { market: 'CH', direction: 'INBOUND', enabled: true }, ctx('admin'))).rejects.toThrow('only run in test mode');
    let route = await passChecks('CH', 'INBOUND', 1050, 'CHF');
    expect(route).toMatchObject({ enabled: true, blockers: [] });
    // Another service: the checks proved the old one - off and cleared.
    route = await RM.updateDigitisationRoute(null, { market: 'CH', direction: 'INBOUND', input: { ...swissPost, service: 'PostPacEconomy' } }, ctx('admin'));
    expect(route.enabled).toBe(false);
    expect(route.checks.filter((check: any) => check.recorded)).toHaveLength(0);
    await RM.updateDigitisationRoute(null, { market: 'CH', direction: 'INBOUND', input: swissPost }, ctx('admin'));
    expect((await passChecks('CH', 'INBOUND', 1050, 'CHF')).enabled).toBe(true);
    await RM.updateDigitisationRoute(null, { market: 'CH', direction: 'RETURN', input: { ...swissPost, dropOff: null } }, ctx('admin'));
    expect((await passChecks('CH', 'RETURN', 1050, 'CHF')).enabled).toBe(true);
    expect(await prisma.adminAuditLog.count({ where: { area: 'digitisation.routes' } })).toBeGreaterThan(5);
  });

  it('keeps a route without an eligible drop-off service closed', async () => {
    await RM.updateDigitisationRoute(null, { market: 'FR', direction: 'INBOUND', input: { ...upsImport, dropOff: null } }, ctx('admin'));
    const fr = (await RQ.digitisationRoutes(null, {}, ctx('admin'))).find((r: any) => r.market === 'FR' && r.direction === 'INBOUND');
    expect(fr.blockers).toContain('No drop-off finder is set for customers.');
    // Customers: no checkout from France.
    const basket = { country: 'FR', lines: [{ sku: 'CASSETTE', quantity: 2 }], originals: 'DONATE', declaredValueCents: 5000, insured: false };
    const checkout = await Q.digitisationCheckout(null, { input: basket }, ctx('customer'));
    expect(checkout.problems).toContain('We cannot send shipping labels in France yet.');
    // An admin trying the configured route on the TEST key gets no label either.
    const tried = await Q.digitisationShippingOptions(null, { input: { ...basket, pickupAddress: { ...deAddress, country: 'FR', postalCode: '75001', city: 'Paris', phone: '+33 1 23 45 67 89' } } }, ctx('admin'));
    expect(tried.inbound).toEqual([]);
    expect(tried.problems).toContain('No drop-off service is set up for your country yet, so we cannot send you a label.');
  });

  // ── Launch switch off ─────────────────────────────────────────────────────
  it('takes no Swiss order while the launch switch is off - admins included', async () => {
    const checkout = await Q.digitisationCheckout(null, { input: chInput() }, ctx('customer'));
    expect(checkout.available).toBe(false);
    expect(checkout.seller).toBeNull();
    expect(checkout.problems).toContain('Orders from Switzerland are not open yet.');
    await expect(M.createDigitisationOrder(null, { input: chInput() }, ctx('customer'))).rejects.toThrow('Switzerland');
    await expect(M.createDigitisationOrder(null, { input: chInput() }, ctx('admin'))).rejects.toThrow('Switzerland');
    expect(apollon.calls.sessions).toHaveLength(0);
    expect(llc.calls.sessions).toHaveLength(0);
    expect(await prisma.digitisationOrder.count()).toBe(0);
  });

  it('opens only when the Swiss Stripe account is verified', async () => {
    process.env.STRIPE_APOLLON_CH_ACCOUNT_ID = 'acct_someone_else';
    clearMerchantAccountCache();
    await expect(LM.setDigitisationChPilot(null, { enabled: true }, ctx('admin'))).rejects.toThrow('another account');
    process.env.STRIPE_APOLLON_CH_ACCOUNT_ID = APOLLON_ACCOUNT;
    clearMerchantAccountCache();
    await expect(LM.setDigitisationChPilot(null, { enabled: true }, ctx('customer'))).rejects.toThrow();
    const status = await LM.setDigitisationChPilot(null, { enabled: true }, ctx('admin'));
    expect(status).toMatchObject({ enabled: true, accountVerified: true, stripeMode: 'TEST', webhookConfigured: true, pickupEnabled: false, shippingRouteEnabled: true, returnRouteEnabled: true });
    expect(await prisma.adminAuditLog.count({ where: { target: CH_PILOT_SETTING } })).toBe(1);
  });

  // ── Quote before charging ─────────────────────────────────────────────────
  let first = '';
  it('quotes the exact shipment on the route before checkout', async () => {
    const { options } = await quote({ ...chBasket(), pickupAddress: chAddress });
    expect(options.problems).toEqual([]);
    const [inbound] = options.inbound;
    expect(inbound).toMatchObject({ leg: 'INBOUND', carrier: 'SwissPost', service: 'PostPacPriority', rawCents: 1050, rawCurrency: 'CHF', currency: 'CHF', dropOffCarrier: 'Swiss Post', dropOffUrl: 'https://places.post.ch/?q=8001' });
    expect(inbound.amountCents).toBe(Math.round(1050 * 1.05));
    expect(options.returnOptions[0]).toMatchObject({ leg: 'RETURN', carrier: 'SwissPost', rawCents: 1050 });
    // The quote names provider, account, route, parcel and expiry; the
    // shipment went to the route's account with the real addresses.
    const row = await prisma.digitisationRateQuote.findUniqueOrThrow({ where: { id: inbound.id } });
    expect(row).toMatchObject({ provider: 'EASYPOST', routeId: 'route-ch-in', carrierAccountId: 'ca_swisspost_apollon', rawCents: 1050, rawCurrency: 'CHF', amountCents: inbound.amountCents, currency: 'CHF', declaredValueCents: 0 });
    expect(row.parcel).toMatchObject({ lengthCm: expect.any(Number), weightKg: expect.any(Number) });
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 100 * 60_000);
    const sent = ep.calls.created.find((input) => input.from.zip === '8001');
    expect(sent).toMatchObject({ carrierAccounts: ['ca_swisspost_apollon'], to: { zip: '8005', country: 'CH' }, customs: null, parcel: { weight: expect.any(Number), length: expect.any(Number) } });
    // The same inputs reuse the fresh quote.
    const createdBefore = ep.calls.created.length;
    await quote({ ...chBasket(), pickupAddress: chAddress });
    expect(ep.calls.created.length).toBe(createdBefore);

    // Inbound and return shipping are separate lines.
    const checkout = await Q.digitisationCheckout(null, { input: { ...chBasket(), inboundRateId: inbound.id, returnRateId: options.returnOptions[0].id } }, ctx('customer'));
    expect(checkout.extraLines.map((line: any) => [line.sku, line.totalCents])).toEqual([['SHIPPING_INBOUND', inbound.amountCents], ['SHIPPING_RETURN', options.returnOptions[0].amountCents]]);
    expect(checkout.shippingEstimated).toBe(false);
  });

  it('requotes when the address, parcel or declared value changes', async () => {
    const { ids } = await quote({ ...chBasket(), pickupAddress: chAddress });
    await expect(M.createDigitisationOrder(null, { input: chInput() }, ctx('customer'))).rejects.toThrow('Get the price');
    await expect(M.createDigitisationOrder(null, { input: { ...chInput(), ...ids, pickupAddress: { ...chAddress, postalCode: '3011', city: 'Bern' } } }, ctx('customer'))).rejects.toThrow('changed');
    await expect(M.createDigitisationOrder(null, { input: { ...chInput(), ...ids, lines: [{ sku: 'CASSETTE', quantity: 40 }] } }, ctx('customer'))).rejects.toThrow('changed');
    await expect(M.createDigitisationOrder(null, { input: { ...chInput(), ...ids, declaredValueCents: 30000 } }, ctx('customer'))).rejects.toThrow('changed');
    // An expired quote: look at a new price first.
    await prisma.digitisationRateQuote.update({ where: { id: ids.inboundRateId }, data: { expiresAt: new Date(Date.now() + 10 * 60_000) } });
    await expect(M.createDigitisationOrder(null, { input: { ...chInput(), ...ids } }, ctx('customer'))).rejects.toThrow('expired');
    // A quote of another customer is not usable.
    const theirs = await quote({ ...chBasket(), pickupAddress: chAddress }, 'other');
    await expect(M.createDigitisationOrder(null, { input: { ...chInput(), ...theirs.ids } }, ctx('customer'))).rejects.toThrow('again');
    expect(apollon.calls.sessions).toHaveLength(0);
  });

  it('sells a Swiss order as Apollon Care AG with the quoted label and no pickup day', async () => {
    const checkout = await Q.digitisationCheckout(null, { input: chInput() }, ctx('customer'));
    expect(checkout.seller).toMatchObject({ code: 'APOLLON_CH', legalName: 'Apollon Care AG', storefront: 'mymusic.coach', policyKind: 'CH_PILOT_TERMS', policyVersion: 2, deliveryMethod: 'DROP_OFF' });
    expect(checkout.pickupDates).toBeUndefined();
    await expect(place({ ...chInput(), acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] })).rejects.toThrow('Please accept');

    const started = await place(chInput());
    first = started.number;
    expect(started.checkoutUrl).toContain('apollon');
    expect(llc.calls.sessions).toHaveLength(0);
    const params = apollon.calls.sessions[0];
    expect(params.metadata).toMatchObject({ type: 'digitisation', merchant: 'APOLLON_CH', orderNumber: first, userId: users.customer.id });
    expect(params.expires_at).toBeGreaterThan(Date.now() / 1000 + 29 * 60);
    expect(params.line_items.map((line: any) => line.price_data.product_data.name).join(' | ')).toMatch(/Prepaid label to our studio .*\| Return of your originals/);

    const row = await order(first);
    expect(row).toMatchObject({ merchant: 'APOLLON_CH', merchantAccountRef: APOLLON_ACCOUNT, deliveryMethod: 'DROP_OFF', pickupDate: null, currency: 'CHF', status: 'PENDING_PAYMENT' });
    expect((row.quote as any).shipping.inbound).toMatchObject({ provider: 'EASYPOST', routeId: 'route-ch-in', carrierAccountId: 'ca_swisspost_apollon', carrier: 'SwissPost', service: 'PostPacPriority', rawCents: 1050, rawCurrency: 'CHF', currency: 'CHF', expiresAt: expect.any(String) });
    expect(row.totalCents).toBe(row.lines.reduce((sum, line) => sum + line.totalCents, 0));
    expect(row.events.map((e) => e.message).join(' ')).not.toMatch(/pickup/i);
  });

  it('refuses to change the merchant or delivery method of an order', async () => {
    const row = await order(first);
    await expect(prisma.digitisationOrder.update({ where: { id: row.id }, data: { merchant: 'LLC' } })).rejects.toThrow();
    await expect(prisma.digitisationOrder.update({ where: { id: row.id }, data: { merchantAccountRef: 'acct_other' } })).rejects.toThrow();
    await expect(prisma.digitisationOrder.update({ where: { id: row.id }, data: { deliveryMethod: 'COURIER_PICKUP' } })).rejects.toThrow();
    expect((await order(first)).merchant).toBe('APOLLON_CH');
  });

  it('refuses the Swiss payment on the LLC endpoint and a foreign account event', async () => {
    const sessionId = sessionOf(apollon, first);
    const onLlc = paidEvent(apollon, sessionId, SECRETS.llc);
    await handleStripeWebhook(prisma, onLlc.body, onLlc.signature);
    const connected = paidEvent(apollon, sessionId, SECRETS.apollon, { account: 'acct_connected' });
    expect(await handleDigitisationMerchantWebhook(prisma, connected.body, connected.signature)).toBe('rejected');
    const forged = paidEvent(apollon, sessionId, 'whsec_wrong');
    await expect(handleDigitisationMerchantWebhook(prisma, forged.body, forged.signature)).rejects.toThrow();
    expect((await order(first)).status).toBe('PENDING_PAYMENT');
    expect(await prisma.payment.count({ where: { providerRef: sessionId } })).toBe(0);
  });

  // ── After payment: one label ──────────────────────────────────────────────
  it('buys exactly one label however often the payment event is replayed', async () => {
    const sessionId = sessionOf(apollon, first);
    const event = paidEvent(apollon, sessionId, SECRETS.apollon);
    expect(await handleDigitisationMerchantWebhook(prisma, event.body, event.signature)).toBe('ok');
    expect(await handleDigitisationMerchantWebhook(prisma, event.body, event.signature)).toBe('ok');
    await M.reconcileDigitisationPayment(null, { sessionId }, ctx('customer'));
    expect((await order(first)).status).toBe('PAID');
    // Two label jobs at once (two API pods), then the replay again.
    await Promise.all([runDropOffLabels(prisma), runDropOffLabels(prisma)]);
    await handleDigitisationMerchantWebhook(prisma, event.body, event.signature);
    await runDropOffLabels(prisma);

    const row = await order(first);
    const shipmentId = (row.quote as any).shipping.inbound.shipmentId;
    expect(ep.calls.buys.filter((id) => id === shipmentId)).toHaveLength(1);
    expect(row.status).toBe('LABEL_READY');
    expect(row.events.filter((e) => e.type === 'PAID')).toHaveLength(1);
    expect(row.events.filter((e) => e.type === 'LABEL_READY')).toHaveLength(1);
    expect(row.events.map((e) => e.type)).not.toContain('PICKUP_BOOKED');
    expect(await prisma.payment.count({ where: { providerRef: sessionId } })).toBe(1);
    // The quoted service on the quoted account, never the cheaper decoy.
    expect(row.shipments).toHaveLength(1);
    expect(row.shipments[0]).toMatchObject({ direction: 'INBOUND', status: 'LABEL_PURCHASED', carrier: 'SwissPost', service: 'PostPacPriority', carrierAccountId: 'ca_swisspost_apollon', routeId: 'route-ch-in', quotedCents: 1050, costCents: 1050, costCurrency: 'CHF', easypostShipmentId: shipmentId });
    const mails = await prisma.mailOutboxMessage.findMany({ where: { subject: { contains: first } }, orderBy: { createdAt: 'asc' } });
    expect(mails.map((mail) => mail.subject)).toEqual([`Your digitisation order ${first} is confirmed`, `Your prepaid shipping label - order ${first}`]);
    expect(mails[0].html).toContain('Apollon Care AG');
    expect(mails[1].html).toContain('https://places.post.ch/?q=8001');

    // The customer's order page: printable label, tracking, drop-off point.
    const view = await Q.digitisationOrder(null, { number: first }, ctx('customer'));
    expect(view.statusLabel).toBe('Label ready - drop your parcel off');
    expect(view.shipments[0]).toMatchObject({ labelUrl: `https://easypost.test/labels/${shipmentId}.pdf`, trackingCode: expect.stringMatching(/^TRK/), dropOff: { eligible: true, carrierName: 'Swiss Post', url: 'https://places.post.ch/?q=8001' }, forms: [] });
    expect(view.canCancel).toBe(false);
  });

  it('never gives a drop-off order to the courier pickup job', async () => {
    expect(await runShippingBookings(prisma)).toEqual({ booked: 0, failed: 0, onHold: 0 });
  });

  it('stays "label ready" until the first carrier scan, then follows the parcel', async () => {
    const row = await order(first);
    const label = row.shipments[0];
    expect(await track(label.easypostShipmentId!, label.trackingCode!, 'pre_transit', 'Label created')).toBe('ok');
    expect((await order(first)).status).toBe('LABEL_READY');
    expect((await order(first)).shipments[0].status).toBe('LABEL_PURCHASED');
    await track(label.easypostShipmentId!, label.trackingCode!, 'in_transit', 'Handed in at Zürich 1');
    expect((await order(first)).status).toBe('IN_TRANSIT');
    await track(label.easypostShipmentId!, label.trackingCode!, 'delivered', 'Delivered to the lab');
    expect((await order(first)).status).toBe('RECEIVED');
  });

  it('puts a payment of the wrong amount on hold and buys no label', async () => {
    const started = await place(chInput());
    const event = paidEvent(apollon, sessionOf(apollon, started.number), SECRETS.apollon, { amount: 100 });
    await handleDigitisationMerchantWebhook(prisma, event.body, event.signature);
    await runDropOffLabels(prisma);
    const row = await order(started.number);
    expect(row.status).toBe('ON_HOLD');
    expect(row.shipments).toHaveLength(0);
    expect(row.events.some((e) => e.type === 'ON_HOLD' && !e.customerVisible)).toBe(true);
  });

  it('looks up a purchase that timed out instead of buying a second label', async () => {
    const started = await place(chInput('DONATE'));
    await pay(apollon, started.number, SECRETS.apollon);
    ep.flags.timeoutAfterBuy = true;
    const firstTry = await runDropOffLabels(prisma);
    expect(firstTry.failed).toBe(1);
    let row = await order(started.number);
    expect(row.status).toBe('PAID');
    expect(row.shippingError).toContain('timeout');
    expect(row.shipments[0].purchaseRequestedAt).not.toBeNull();
    // The carrier did buy it; the next attempt finds it.
    await prisma.digitisationOrder.update({ where: { id: row.id }, data: { shippingRetryAt: ago(1) } });
    await runDropOffLabels(prisma);
    row = await order(started.number);
    expect(row.status).toBe('LABEL_READY');
    expect(ep.calls.buys.filter((id) => id === row.shipments[0].easypostShipmentId)).toHaveLength(1);
    expect(row.shipments[0].trackingCode).toMatch(/^TRK/);
  });

  it('holds the order when the carrier price went up, and never charges the customer more', async () => {
    const started = await place(chInput('DONATE'));
    await pay(apollon, started.number, SECRETS.apollon);
    let row = await order(started.number);
    // The quote is old by the time the job runs, and the price rose.
    await prisma.digitisationOrder.update({ where: { id: row.id }, data: { quote: { ...(row.quote as any), shipping: { ...(row.quote as any).shipping, inbound: { ...(row.quote as any).shipping.inbound, quotedAt: ago(180).toISOString() } } } } });
    ep.prices['SwissPost:PostPacPriority']!.cents = 1290;
    const buysBefore = ep.calls.buys.length;
    try {
      await runDropOffLabels(prisma);
      row = await order(started.number);
      expect(row.status).toBe('ON_HOLD');
      expect(ep.calls.buys.length).toBe(buysBefore);
      expect(row.shippingError).toContain('now costs 12.90 CHF, the quote was 10.50 CHF');
      expect(row.events.find((e) => e.type === 'ON_HOLD')!.message).toContain('not be charged anything more');
      expect(await prisma.supportTicket.count({ where: { orderId: row.id } })).toBe(1);
      // The admin accepts the new price; the lab pays the difference.
      const sessions = apollon.calls.sessions.length;
      await M.retryDigitisationShipping(null, { number: started.number, approvedCostCents: 1290 }, ctx('admin'));
      row = await order(started.number);
      expect(row.status).toBe('LABEL_READY');
      expect(row.shipments[0]).toMatchObject({ costCents: 1290, quotedCents: 1050, approvedCostCents: 1290 });
      expect(row.totalCents).toBe(row.lines.reduce((sum, line) => sum + line.totalCents, 0));
      expect(apollon.calls.sessions.length).toBe(sessions);
    } finally {
      ep.prices['SwissPost:PostPacPriority']!.cents = 1050;
    }
  });

  it('never substitutes another carrier when the quoted service is gone', async () => {
    const started = await place(chInput('DONATE'));
    await pay(apollon, started.number, SECRETS.apollon);
    const row = await order(started.number);
    await prisma.digitisationOrder.update({ where: { id: row.id }, data: { quote: { ...(row.quote as any), shipping: { ...(row.quote as any).shipping, inbound: { ...(row.quote as any).shipping.inbound, quotedAt: ago(180).toISOString() } } } } });
    const saved = ep.prices['SwissPost:PostPacPriority'];
    ep.prices['SwissPost:PostPacPriority'] = null;
    try {
      await runDropOffLabels(prisma);
      const held = await order(started.number);
      expect(held.status).toBe('ON_HOLD');
      expect(held.shippingError).toContain('no longer offered');
      expect(held.shipments.every((s) => s.status === 'CREATED')).toBe(true);
      expect(ep.calls.buys).not.toContain(held.shipments[0].easypostShipmentId);
    } finally {
      ep.prices['SwissPost:PostPacPriority'] = saved;
    }
  });

  it('requotes a later "Pay now" and refuses it when the price has gone up', async () => {
    const started = await place(chInput('DONATE'));
    const row = await order(started.number);
    const shipping = (row.quote as any).shipping;
    await prisma.digitisationOrder.update({ where: { id: row.id }, data: { quote: { ...(row.quote as any), shipping: { ...shipping, inbound: { ...shipping.inbound, expiresAt: ago(1).toISOString() } } } } });
    // Same price: a fresh quote, the customer pays what the order says.
    const again = await M.payDigitisationOrder(null, { number: started.number }, ctx('customer'));
    expect(again.checkoutUrl).toContain('apollon');
    const renewed = (await order(started.number)).quote as any;
    expect(new Date(renewed.shipping.inbound.expiresAt).getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);
    // Higher price: not payable, nothing charged.
    await prisma.digitisationOrder.update({ where: { id: row.id }, data: { quote: { ...renewed, shipping: { ...renewed.shipping, inbound: { ...renewed.shipping.inbound, expiresAt: ago(1).toISOString() } } } } });
    ep.prices['SwissPost:PostPacPriority']!.cents = 1900;
    await prisma.digitisationRateQuote.updateMany({ data: { expiresAt: ago(1) } });
    try {
      await expect(M.payDigitisationOrder(null, { number: started.number }, ctx('customer'))).rejects.toThrow('shipping price has changed');
    } finally {
      ep.prices['SwissPost:PostPacPriority']!.cents = 1050;
      await prisma.digitisationRateQuote.updateMany({ data: { expiresAt: ago(1) } });
    }
  });

  // ── Lab, private playback, ZIP ────────────────────────────────────────────
  it('runs the lab workflow into a private recording only the customer can open', async () => {
    await expect(LM.advanceDigitisationOrder(null, { number: first, status: 'IN_PROGRESS' }, ctx('admin'))).rejects.toThrow('Check the parcel in');
    let view = await LM.receiveDigitisationParcel(null, { number: first, itemCount: 2, note: 'Tape 2 case cracked' }, ctx('admin'));
    expect(view.events.some((e: any) => e.type === 'INTAKE' && e.message.includes('all 2 items'))).toBe(true);
    await expect(LM.receiveDigitisationParcel(null, { number: first, itemCount: 2 }, ctx('admin'))).rejects.toThrow('checked in already');
    await LM.advanceDigitisationOrder(null, { number: first, status: 'IN_PROGRESS' }, ctx('admin'));
    await expect(LM.advanceDigitisationOrder(null, { number: first, status: 'FILES_READY' }, ctx('admin'))).rejects.toThrow('Attach at least one recording');
    view = await LM.addDigitisationRecording(null, { number: first, input: { title: 'Tape 1', date: '1979', tracks: [{ fileUrl: 'local://upload/a', label: 'Side A' }, { fileUrl: 'local://upload/b', label: 'Side B' }] } }, ctx('admin'));
    expect(view.recordings).toHaveLength(1);
    expect(view.zipUrl).toBeNull();
    view = await LM.advanceDigitisationOrder(null, { number: first, status: 'FILES_READY' }, ctx('admin'));
    expect(view.status).toBe('FILES_READY');

    const item = await prisma.libraryItem.findUniqueOrThrow({ where: { id: view.recordings[0].id } });
    expect(item).toMatchObject({ visibility: 'PRIVATE', uploadedById: users.customer.id, year: 1979 });
    expect(canViewItem(users.customer, item)).toBe(true);
    expect(canViewItem(users.other, item)).toBe(false);
    expect(canViewItem(null, item)).toBe(false);
    expect(await prisma.libraryItem.count({ where: { id: item.id, ...visibleItemWhere(users.other) } as any })).toBe(0);
    expect(await prisma.libraryItem.count({ where: { id: item.id, ...visibleItemWhere(users.customer) } as any })).toBe(1);
    const signed = itemMediaUrl(item, `/api/library/items/${item.id}/files/0`);
    expect(mediaRequestAllowed(item, new URL(signed, 'https://x').searchParams.get('t'))).toBe(true);
    expect(mediaRequestAllowed(item, undefined)).toBe(false);

    const mine = await Q.digitisationOrder(null, { number: first }, ctx('customer'));
    expect(mine.zipUrl).toMatch(/recordings\.zip\?t=/);
    await expect(Q.digitisationOrder(null, { number: first }, ctx('other'))).rejects.toThrow('Order not found');
    expect((await Q.myDigitisationOrders(null, {}, ctx('other'))).length).toBe(0);
    const token = new URL(mine.zipUrl, 'https://x').searchParams.get('t');
    const found = await orderZipEntries(prisma, first, token);
    expect(found!.entries.map((entry) => entry.name)).toEqual([`${first}/01 Tape 1/01 Side A.flac`, `${first}/01 Tape 1/02 Side B.flac`]);
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (chunk) => chunks.push(chunk));
    await streamOrderZip(out, found!.entries);
    expect(Buffer.concat(chunks).subarray(0, 4).readUInt32LE(0)).toBe(0x04034b50);
    expect(await orderZipEntries(prisma, first, undefined)).toBeNull();
    expect(await orderZipEntries(prisma, first, `${token}x`)).toBeNull();
    const other = await prisma.digitisationOrder.findFirstOrThrow({ where: { number: { not: first } } });
    const otherToken = (await import('../lib/signedLinks')).linkToken('order-zip', other.id);
    expect(await orderZipEntries(prisma, first, otherToken)).toBeNull();
  });

  it('sends the originals back on the quoted return service when chosen', async () => {
    const view = await M.buyDigitisationReturnLabel(null, { number: first }, ctx('admin'));
    expect(view.status).toBe('RETURN_SHIPPED');
    const ret = view.shipments.find((s: any) => s.direction === 'RETURN');
    expect(ret).toMatchObject({ carrier: 'SwissPost', service: 'PostPacPriority', status: 'LABEL_PURCHASED' });
    const stored = await prisma.digitisationShipment.findUniqueOrThrow({ where: { id: ret.id } });
    expect(stored).toMatchObject({ routeId: 'route-ch-ret', carrierAccountId: 'ca_swisspost_apollon', quotedCents: 1050, costCents: 1050 });
    // The return label stays with the lab.
    expect((await Q.digitisationOrder(null, { number: first }, ctx('customer'))).shipments.find((s: any) => s.direction === 'RETURN').labelUrl).toBeNull();
    await expect(M.buyDigitisationReturnLabel(null, { number: first }, ctx('admin'))).rejects.toThrow();
    await track(stored.easypostShipmentId!, stored.trackingCode!, 'delivered', 'Delivered');
    expect((await order(first)).status).toBe('COMPLETED');
  });

  it('creates no return shipment when the originals were not asked back', async () => {
    const started = await place(chInput('DISPOSE'));
    const number = started.number;
    expect((await order(number)).quote).toMatchObject({ shipping: { return: null } });
    expect((await order(number)).lines.map((line) => line.sku)).not.toContain('SHIPPING_RETURN');
    await pay(apollon, number, SECRETS.apollon);
    await runDropOffLabels(prisma);
    await LM.receiveDigitisationParcel(null, { number, itemCount: 2 }, ctx('admin'));
    await LM.advanceDigitisationOrder(null, { number, status: 'IN_PROGRESS' }, ctx('admin'));
    await LM.addDigitisationRecording(null, { number, input: { title: 'Tape', tracks: [{ fileUrl: 'local://upload/c' }] } }, ctx('admin'));
    await LM.advanceDigitisationOrder(null, { number, status: 'FILES_READY' }, ctx('admin'));
    const created = ep.calls.created.length;
    await expect(M.buyDigitisationReturnLabel(null, { number }, ctx('admin'))).rejects.toThrow('no return shipment');
    expect(ep.calls.created.length).toBe(created);
    const done = await LM.completeDigitisationOrder(null, { number }, ctx('admin'));
    expect(done.status).toBe('COMPLETED');
    expect(done.shipments.map((s: any) => s.direction)).toEqual(['INBOUND']);
    expect(done.events.some((e: any) => e.type === 'ORIGINALS_DISPOSED')).toBe(true);
  });

  // ── Cross-border: customs papers and import charges ───────────────────────
  it('ships DE -> CH with customs paperwork and import charges kept apart from transport', async () => {
    for (const direction of ['INBOUND', 'RETURN']) {
      await RM.updateDigitisationRoute(null, { market: 'DE', direction, input: { ...upsImport, ...(direction === 'RETURN' ? { dropOff: null, importChargesPayer: 'CUSTOMER_ON_DELIVERY' } : {}) } }, ctx('admin'));
    }
    const route = (await RQ.digitisationRoutes(null, {}, ctx('admin'))).find((r: any) => r.market === 'DE' && r.direction === 'INBOUND');
    expect(route).toMatchObject({ crossBorder: true, customsProcedure: upsImport.customsProcedure, importChargesPayer: 'CUSTOMER_AT_CHECKOUT' });
    await passChecks('DE', 'INBOUND', 3200, 'CHF');
    await passChecks('DE', 'RETURN', 3200, 'CHF');

    const basket = { country: 'DE', lines: [{ sku: 'CASSETTE', quantity: 2 }], originals: 'RETURN', insured: false };
    const input = { ...basket, declaredValueCents: 20000, pickupAddress: deAddress, acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] };
    // The customs declaration needs a value.
    expect((await quote({ ...input, declaredValueCents: 0 })).options.problems).toContain('Enter the value of your recordings: it goes on the customs declaration.');
    const { options, ids } = await quote(input);
    // Swiss-billed import service: quoted in CHF, charged in EUR.
    expect(options.inbound[0]).toMatchObject({ carrier: 'UPS', service: 'Standard', rawCents: 3200, rawCurrency: 'CHF', currency: 'EUR' });
    const sent = ep.calls.created.find((entry) => entry.from.zip === '10115');
    expect(sent).toMatchObject({ carrierAccounts: ['ca_ups_apollon'], options: { incoterm: 'DAP' }, customs: { contents_type: 'other', customs_items: [expect.objectContaining({ quantity: 2, origin_country: 'DE' })] } });

    const checkout = await Q.digitisationCheckout(null, { input: { ...input, ...ids } }, ctx('customer'));
    expect(checkout.extraLines.map((line: any) => line.sku)).toEqual(['SHIPPING_INBOUND', 'SHIPPING_RETURN', 'IMPORT_CHARGES']);
    const charges = checkout.extraLines.find((line: any) => line.sku === 'IMPORT_CHARGES');
    // 8.1% of EUR 200 + CHF 15 brokerage at the fallback rate (0.94 CHF/EUR)
    expect(charges.totalCents).toBe(1620 + Math.ceil(1500 / 0.94));
    expect(checkout.importCharges).toEqual([
      { leg: 'INBOUND', amountCents: charges.totalCents, payer: 'CUSTOMER_AT_CHECKOUT', charged: true },
      { leg: 'RETURN', amountCents: expect.any(Number), payer: 'CUSTOMER_ON_DELIVERY', charged: false },
    ]);
    expect(checkout.seller.code).toBe('LLC');

    const started = await M.createDigitisationOrder(null, { input: { ...input, ...ids } }, ctx('customer'));
    const session = llc.calls.sessions.pop();
    expect(session.line_items.map((line: any) => line.price_data.product_data.name)).toEqual(expect.arrayContaining([expect.stringContaining('Estimated import charges')]));
    expect(session.line_items[0].price_data.currency).toBe('eur');
    await pay(llc, started.number, SECRETS.llc);
    await runDropOffLabels(prisma);
    const view = await Q.digitisationOrder(null, { number: started.number }, ctx('customer'));
    expect(view.status).toBe('LABEL_READY');
    expect(view.shipments[0]).toMatchObject({ carrier: 'UPS', forms: [{ type: 'commercial_invoice', url: expect.stringContaining('-ci.pdf') }], dropOff: { carrierName: 'UPS', url: 'https://www.ups.com/dropoff/?loc=en_DE&postal=10115' } });
    expect(view.events.find((e: any) => e.type === 'LABEL_READY').message).toContain('customs documents');
  });

  // ── Cancellation and refunds go back to the Swiss account ─────────────────
  it('refunds a cancelled Swiss order on the Swiss account', async () => {
    const started = await place(chInput());
    const sessionId = sessionOf(apollon, started.number);
    await pay(apollon, started.number, SECRETS.apollon);
    const llcRefunds = llc.calls.refunds.length;
    const view = await M.cancelDigitisationOrder(null, { number: started.number, reason: 'Changed my mind' }, ctx('customer'));
    expect(view.status).toBe('REFUNDED');
    expect(apollon.calls.refunds.pop()).toMatchObject({ params: { payment_intent: `pi_${sessionId}` }, options: { idempotencyKey: expect.stringContaining('digitisation-refund-') } });
    expect(llc.calls.refunds).toHaveLength(llcRefunds);
    // A refunded order gets no label.
    await runDropOffLabels(prisma);
    expect((await order(started.number)).shipments).toHaveLength(0);
    const unpaid = await place(chInput());
    await M.cancelDigitisationOrder(null, { number: unpaid.number }, ctx('customer'));
    expect(apollon.calls.expired).toContain(sessionOf(apollon, unpaid.number));
  });

  it('support refunds a Swiss order on the Swiss account', async () => {
    const S = supportResolvers.Mutation as any;
    const ticket = await S.createSupportTicket(null, { input: { type: 'BILLING', subject: 'Refund please', body: 'A partial refund, please.', orderNumber: first } }, ctx('customer'));
    const [apollonBefore, llcBefore] = [apollon.calls.refunds.length, llc.calls.refunds.length];
    await S.supportRefund(null, { number: ticket.number, amountCents: 500, note: 'Goodwill' }, ctx('admin'));
    expect(apollon.calls.refunds.length).toBe(apollonBefore + 1);
    expect(apollon.calls.refunds[apollonBefore]).toMatchObject({ params: { amount: 500, payment_intent: `pi_${sessionOf(apollon, first)}` } });
    expect(llc.calls.refunds.length).toBe(llcBefore);
    expect((await order(first)).refundedCents).toBe(500);
  });

  // ── Rollback switches ─────────────────────────────────────────────────────
  it('a route switched off takes no new orders; paid ones still get their label', async () => {
    const started = await place(chInput('DONATE'));
    await pay(apollon, started.number, SECRETS.apollon);
    await RM.setDigitisationRouteEnabled(null, { market: 'CH', direction: 'INBOUND', enabled: false }, ctx('admin'));
    const checkout = await Q.digitisationCheckout(null, { input: chInput() }, ctx('customer'));
    expect(checkout.problems).toContain('We cannot send shipping labels in Switzerland yet.');
    await runDropOffLabels(prisma);
    expect((await order(started.number)).status).toBe('LABEL_READY');
    await RM.setDigitisationRouteEnabled(null, { market: 'CH', direction: 'INBOUND', enabled: true }, ctx('admin'));
  });

  it('takes no payment once the launch switch is off, and refunds a late one', async () => {
    const open = await place(chInput());
    const status = await LM.setDigitisationChPilot(null, { enabled: false }, ctx('admin'));
    expect(status.enabled).toBe(false);
    const sessionsBefore = apollon.calls.sessions.length;
    await expect(M.payDigitisationOrder(null, { number: open.number }, ctx('customer'))).rejects.toThrow('paused');
    await expect(M.createDigitisationOrder(null, { input: chInput() }, ctx('customer'))).rejects.toThrow('Switzerland');
    expect(apollon.calls.sessions.length).toBe(sessionsBefore);
    const sessionId = sessionOf(apollon, open.number);
    await pay(apollon, open.number, SECRETS.apollon);
    const row = await order(open.number);
    expect(row.status).toBe('REFUNDED');
    expect(row.paidAt).toBeNull();
    expect(apollon.calls.refunds.pop()).toMatchObject({ params: { payment_intent: `pi_${sessionId}` } });
    await runDropOffLabels(prisma);
    expect((await order(open.number)).shipments).toHaveLength(0);
    expect((await order(first)).merchant).toBe('APOLLON_CH');
  });

  // ── The LLC: US -> CH lab, cross-border, unchanged payments ─────────────
  const upsUs = {
    ...upsImport,
    service: 'Expedited',
    importCharges: '{"dutyPercent":0,"taxPercent":8.1,"brokerageCents":1500,"currency":"CHF"}',
    dropOff: { carrierName: 'UPS', url: 'https://www.ups.com/dropoff/?loc=en_US&postal={postalCode}' },
  };
  it('keeps US -> CH closed until the customs procedure and import payer are confirmed', async () => {
    await RM.updateDigitisationRoute(null, { market: 'US', direction: 'INBOUND', input: { ...upsUs, customsProcedure: null, importChargesPayer: null, importCharges: null } }, ctx('admin'));
    const bare = (await RQ.digitisationRoutes(null, {}, ctx('admin'))).find((r: any) => r.market === 'US' && r.direction === 'INBOUND');
    expect(bare).toMatchObject({ labCode: 'CH', crossBorder: true, enabled: false });
    expect(bare.blockers).toEqual(expect.arrayContaining(['Cross-border: the customs procedure is not confirmed.', 'Cross-border: who pays import charges is not confirmed.']));
    // Even with every live check passed.
    await expect(passChecks('US', 'INBOUND', 6400, 'CHF')).rejects.toThrow('customs procedure is not confirmed');
    await RM.updateDigitisationRoute(null, { market: 'US', direction: 'INBOUND', input: { ...upsUs, importCharges: null } }, ctx('admin'));
    await expect(RM.setDigitisationRouteEnabled(null, { market: 'US', direction: 'INBOUND', enabled: true }, ctx('admin'))).rejects.toThrow('no import charges estimate');
    const checkout = await Q.digitisationCheckout(null, { input: { country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 1 }], originals: 'DONATE', declaredValueCents: 10000, insured: false } }, ctx('customer'));
    expect(checkout.available).toBe(false);
  });

  it('ships US -> CH with customs paperwork, sold and refunded by the LLC on the shared account', async () => {
    await RM.updateDigitisationRoute(null, { market: 'US', direction: 'INBOUND', input: upsUs }, ctx('admin'));
    await passChecks('US', 'INBOUND', 6400, 'CHF');
    const input = { country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 1 }], originals: 'DONATE', pickupAddress: usAddress, declaredValueCents: 10000, insured: false, acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] };
    expect((await quote({ ...input, declaredValueCents: 0 })).options.problems).toContain('Enter the value of your recordings: it goes on the customs declaration.');
    // The return is optional: while CH -> US is off, only donation or recycling.
    expect((await quote({ ...input, originals: 'RETURN' })).options.problems).toContain('We cannot return originals to United States yet - choose donation or recycling, or contact us.');

    const { options, ids } = await quote(input);
    // Swiss-billed import service, quoted in CHF, charged in USD; the decoy and UPS Standard are ignored.
    expect(options.inbound).toHaveLength(1);
    expect(options.inbound[0]).toMatchObject({ carrier: 'UPS', service: 'Expedited', rawCents: 6400, rawCurrency: 'CHF', currency: 'USD' });
    const sent = ep.calls.created.filter((entry) => entry.from.zip === '10001').pop();
    expect(sent).toMatchObject({ to: { zip: '8005', country: 'CH' }, carrierAccounts: ['ca_ups_apollon'], options: { incoterm: 'DAP' }, customs: { customs_items: [expect.objectContaining({ origin_country: 'US' })] } });

    const checkout = await Q.digitisationCheckout(null, { input: { ...input, ...ids } }, ctx('customer'));
    expect(checkout.customsDeclaration).toBe(true);
    expect(checkout.extraLines.map((line: any) => line.sku)).toEqual(['SHIPPING_INBOUND', 'IMPORT_CHARGES']);
    expect(checkout.importCharges).toEqual([{ leg: 'INBOUND', amountCents: checkout.extraLines[1].totalCents, payer: 'CUSTOMER_AT_CHECKOUT', charged: true }]);
    expect(checkout.extraLines[1].totalCents).toBeGreaterThan(810);
    expect(checkout.seller).toMatchObject({ code: 'LLC', legalName: 'Bruneau Music & Media Group LLC', policyKind: 'DIGITISATION_TERMS', deliveryMethod: 'DROP_OFF' });
    expect(checkout.policies.map((doc: any) => doc.kind)).not.toContain('CH_PILOT_TERMS');

    const apollonSessions = apollon.calls.sessions.length;
    const started = await M.createDigitisationOrder(null, { input: { ...input, ...ids } }, ctx('customer'));
    expect(apollon.calls.sessions.length).toBe(apollonSessions);
    const params = llc.calls.sessions[llc.calls.sessions.length - 1];
    expect(params.metadata).toMatchObject({ merchant: 'LLC', orderNumber: started.number });
    expect(params.line_items[0].price_data.currency).toBe('usd');
    expect(params.line_items.map((line: any) => line.price_data.product_data.name)).toEqual(expect.arrayContaining([expect.stringContaining('Estimated import charges')]));
    // The payment page closes when the shipping quote expires.
    expect(params.expires_at).toBeGreaterThan(Date.now() / 1000 + 100 * 60);
    expect(params.expires_at).toBeLessThan(Date.now() / 1000 + 125 * 60);
    expect(await order(started.number)).toMatchObject({ merchant: 'LLC', merchantAccountRef: null, deliveryMethod: 'DROP_OFF', labCode: 'CH', pickupDate: null });

    const sessionId = sessionOf(llc, started.number);
    const wrong = paidEvent(llc, sessionId, SECRETS.apollon);
    expect(await handleDigitisationMerchantWebhook(prisma, wrong.body, wrong.signature)).toBe('rejected');
    const right = paidEvent(llc, sessionId, SECRETS.llc);
    await handleStripeWebhook(prisma, right.body, right.signature);
    await handleStripeWebhook(prisma, right.body, right.signature);
    await runDropOffLabels(prisma);
    const paid = await order(started.number);
    expect(paid.status).toBe('LABEL_READY');
    expect(paid.events.filter((e) => e.type === 'PAID')).toHaveLength(1);
    expect(paid.shipments.map((s) => [s.carrier, s.service, s.carrierAccountId])).toEqual([['UPS', 'Expedited', 'ca_ups_apollon']]);
    const view = await Q.digitisationOrder(null, { number: started.number }, ctx('customer'));
    expect(view.shipments[0]).toMatchObject({ forms: [{ type: 'commercial_invoice', url: expect.stringContaining('-ci.pdf') }], dropOff: { carrierName: 'UPS', url: 'https://www.ups.com/dropoff/?loc=en_US&postal=10001' } });

    // Before the label exists the customer may cancel; afterwards support handles it.
    await expect(M.cancelDigitisationOrder(null, { number: started.number }, ctx('customer'))).rejects.toThrow('label has been issued');
    const unpaidUs = await M.createDigitisationOrder(null, { input: { ...input, ...(await quote(input)).ids } }, ctx('customer'));
    await pay(llc, unpaidUs.number, SECRETS.llc);
    const apollonRefunds = apollon.calls.refunds.length;
    const cancelled = await M.cancelDigitisationOrder(null, { number: unpaidUs.number }, ctx('customer'));
    expect(cancelled.status).toBe('REFUNDED');
    expect(llc.calls.refunds.pop()).toMatchObject({ params: { payment_intent: `pi_${sessionOf(llc, unpaidUs.number)}` } });
    expect(apollon.calls.refunds.length).toBe(apollonRefunds);
  });

  it('offers the optional CH -> US return once that route is checked, import charges kept apart', async () => {
    await expect(RM.updateDigitisationRoute(null, { market: 'US', direction: 'RETURN', input: { ...upsUs, dropOff: null, customsProcedure: null } }, ctx('admin'))).resolves.toBeTruthy();
    await expect(passChecks('US', 'RETURN', 6400, 'CHF')).rejects.toThrow('customs procedure is not confirmed');
    // US import of the returned originals: paid by the customer on delivery, shown, not charged.
    await RM.updateDigitisationRoute(null, { market: 'US', direction: 'RETURN', input: { ...upsUs, dropOff: null, importChargesPayer: 'CUSTOMER_ON_DELIVERY' } }, ctx('admin'));
    await passChecks('US', 'RETURN', 6400, 'CHF');
    const input = { country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 1 }], originals: 'RETURN', pickupAddress: usAddress, declaredValueCents: 10000, insured: false, acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] };
    const { options, ids } = await quote(input);
    expect(options.problems).toEqual([]);
    const back = ep.calls.created.filter((entry) => entry.from.zip === '8005' && entry.to.zip === '10001').pop();
    expect(back).toMatchObject({ to: { country: 'US' }, customs: { customs_items: [expect.anything()] } });
    const checkout = await Q.digitisationCheckout(null, { input: { ...input, ...ids } }, ctx('customer'));
    expect(checkout.extraLines.map((line: any) => line.sku)).toEqual(['SHIPPING_INBOUND', 'SHIPPING_RETURN', 'IMPORT_CHARGES']);
    expect(checkout.importCharges.map((c: any) => [c.leg, c.payer, c.charged])).toEqual([
      ['INBOUND', 'CUSTOMER_AT_CHECKOUT', true],
      ['RETURN', 'CUSTOMER_ON_DELIVERY', false],
    ]);
  });

  it('leaves orders placed before drop-off shipping to the courier flow', async () => {
    const { priceVersionId } = await prisma.digitisationOrder.findFirstOrThrow();
    const legacy = await prisma.digitisationOrder.create({
      data: {
        priceVersionId,
        number: 'MMC-D-2026-9999', userId: users.customer.id, labCode: 'US', country: 'US', currency: 'USD', status: 'PAID', deliveryMethod: 'COURIER_PICKUP', originalsChoice: 'DONATE',
        pickupAddress: usAddress, pickupDate: '2027-01-12', declaredValueCents: 0, insured: false, totalCents: 1000, paidAt: new Date(), shippingAttempts: 6,
        quote: { itemCount: 1, shipping: { inbound: { shipmentId: 'shp_legacy', rateId: 'rate_legacy', carrier: 'USPS', service: 'GroundAdvantage', mode: 'TEST' } } },
      } as any,
    });
    await runDropOffLabels(prisma);
    const row = await prisma.digitisationOrder.findUniqueOrThrow({ where: { id: legacy.id }, include: { shipments: true } });
    expect(row).toMatchObject({ status: 'PAID', deliveryMethod: 'COURIER_PICKUP', pickupDate: '2027-01-12', shippingAttempts: 6 });
    expect(row.shipments).toHaveLength(0);
    expect((await Q.digitisationOrder(null, { number: row.number }, ctx('customer'))).seller.deliveryMethod).toBe('COURIER_PICKUP');
  });

  it('keeps the routes that were never checked off', async () => {
    const routes = await RQ.digitisationRoutes(null, {}, ctx('admin'));
    const on = routes.filter((r: any) => r.enabled).map((r: any) => `${r.market}-${r.direction}`).sort();
    expect(on).toEqual(['CH-INBOUND', 'CH-RETURN', 'DE-INBOUND', 'DE-RETURN', 'US-INBOUND', 'US-RETURN']);
    for (const market of ['FR', 'GB']) {
      const checkout = await Q.digitisationCheckout(null, { input: { country: market, lines: [{ sku: 'CASSETTE', quantity: 1 }], originals: 'DONATE', declaredValueCents: 1000, insured: false } }, ctx('customer'));
      expect(checkout.available).toBe(false);
    }
  });
});
