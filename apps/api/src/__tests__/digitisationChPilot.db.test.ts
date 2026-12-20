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
import { libraryResolvers } from '../resolvers/library';
import { libraryRecordingResolvers } from '../resolvers/libraryRecordings';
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
          const session = { id, object: 'checkout.session', url: `https://checkout.stripe.test/${id}`, metadata: params.metadata, amount_total: amount, currency: params.line_items[0].price_data.currency, payment_status: 'unpaid', payment_intent: null, livemode: name === 'apollon' && /^(sk|rk)_live_/.test(process.env.STRIPE_APOLLON_CH_SECRET_KEY ?? '') };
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

// The client for one key: the account's fake, recording the key each refund used.
function keyed(fake: Fake, key: string) {
  return {
    ...fake,
    refunds: {
      create: async (params: any, options: any) => {
        fake.calls.refunds.push({ params, options, key });
        return { id: `re_${++sequence}` };
      },
    },
  };
}

suite('Swiss pilot and drop-off shipping (database)', () => {
  let prisma: PrismaClient;
  let llc: Fake;
  let ownNumber = '';
  const sendTo = (view: any) => (digitisationOrderResolvers as any).DigitisationOrder.sendTo(view, {}, ctx('customer'));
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
  const chInput = (originals = 'RETURN') => ({ ...chBasket(originals), pickupAddress: chAddress, acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] });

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
    // Final invoice, line by line; across a border with duty, tax and
    // brokerage stated (from the clearance of the returned-originals case).
    const route = (await RQ.digitisationRoutes(null, {}, ctx('admin'))).find((r: any) => r.market === market && r.direction === direction);
    const charges = (treatment: any) => ({
      dutyCents: Math.round((10000 * treatment.dutyPercent) / 100),
      taxCents: Math.round((10000 * treatment.taxPercent) / 100),
      brokerageCents: treatment.brokerageCents,
    });
    const first = route.customs.RETURN ?? route.customs.NO_RETURN;
    const customsLines = route.crossBorder && first ? Object.entries({ DUTY: charges(first).dutyCents, IMPORT_TAX: charges(first).taxCents, BROKERAGE: charges(first).brokerageCents }).map(([kind, amountCents]) => ({ kind, amountCents })) : [];
    await RM.recordDigitisationRouteCheck(null, { ...at, check: 'INVOICE', input: { mode: 'LIVE', invoiceRef: `INV-${market}-${direction}`, quotedCents: amountCents, currency, lines: [{ kind: 'TRANSPORT', amountCents: amountCents - 50 }, { kind: 'FUEL', amountCents: 50 }, ...customsLines] } }, ctx('admin'));
    // A real clearance per customs case, under its configured treatment.
    for (const check of route.checks.map((c: any) => c.name).filter((name: string) => name.startsWith('CUSTOMS_'))) {
      const treatment = route.customs[check.slice('CUSTOMS_'.length)];
      if (!treatment) continue;
      await RM.recordDigitisationRouteCheck(null, {
        ...at,
        check,
        input: { mode: 'LIVE', entryRef: `ENTRY-${market}-${check}`, evidence: 'Clearance documents and broker invoice (fixture)', procedure: treatment.procedure, payer: treatment.payer, currency: treatment.currency, declaredValueCents: 10000, ...charges(treatment), conditionsMet: true },
      }, ctx('admin'));
    }
    return RM.setDigitisationRouteEnabled(null, { ...at, enabled: true }, ctx('admin'));
  }
  // Swiss import of the originals: temporary while they come back,
  // definitive when they stay (donated or recycled).
  const chImport = (payer = 'CUSTOMER_AT_CHECKOUT') => ({
    RETURN: { procedure: 'Temporary importation for processing (inward processing), DAP', payer, dutyPercent: 0, taxPercent: 8.1, brokerageCents: 1500, currency: 'CHF', conditions: 'Re-export of the originals within the deadline; bill of entry discharged' },
    NO_RETURN: { procedure: 'Definitive import, DAP', payer, dutyPercent: 0, taxPercent: 8.1, brokerageCents: 1800, currency: 'CHF' },
  });
  // Re-entry of the returned originals into their country: never assumed
  // duty-free. DE: tax on the service value; US: HTSUS 9801.00.10 only with
  // its conditions evidenced (CBP HQ H350673).
  const deReentry = { procedure: 'Returned goods relief (EU), DAP', payer: 'CUSTOMER_ON_DELIVERY', dutyPercent: 0, taxPercent: 19, brokerageCents: 1500, currency: 'CHF' };
  const usReentry = {
    procedure: 'US entry claiming HTSUS 9801.00.10 (American goods returned)',
    payer: 'CUSTOMER_ON_DELIVERY',
    dutyPercent: 0,
    taxPercent: 0,
    brokerageCents: 2500,
    currency: 'USD',
    exemption: 'HTSUS 9801.00.10',
    conditions: 'Returned within 3 years of export, not advanced in value or improved in condition abroad, 19 CFR 10.1 declarations filed with the entry; otherwise duty applies',
  };
  const swissPost = { carrierAccountIds: ['ca_swisspost_apollon'], carrier: 'SwissPost', service: 'PostPacPriority', rateCurrency: 'CHF', dropOff: { carrierName: 'Swiss Post', url: 'https://places.post.ch/?q={postalCode}' } };
  const upsImport = {
    carrierAccountIds: ['ca_ups_apollon'],
    carrier: 'UPS',
    service: 'Standard',
    rateCurrency: 'CHF',
    providerOptions: '{"incoterm":"DAP"}',
    customs: JSON.stringify(chImport()),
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
      EASYPOST_API_KEY: 'EZAK_fixture',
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
    // The real choice of account and key; only the client is faked.
    merchantStripeProvider.create = (key: string) => keyed(key.includes('apollon') ? apollon : llc, key) as any;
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
    expect(checkout.problems).toContain('Our prepaid label is not available in France yet. To send us your parcel, choose "My own carrier" - or contact us.');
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

  // ── Live orders only after explicit activation ────────────────────────────
  it('keeps Swiss checkout to admin test orders until Switzerland is explicitly activated for live orders', async () => {
    // TEST key: admins place Stripe test orders; the public is closed - never sent to the LLC.
    const asCustomer = await Q.digitisationCheckout(null, { input: chInput() }, ctx('customer'));
    expect(asCustomer).toMatchObject({ available: false, seller: null });
    expect(asCustomer.problems).toContain('Orders from Switzerland are not open yet.');
    const asAdmin = await Q.digitisationCheckout(null, { input: chInput() }, ctx('admin'));
    expect(asAdmin.seller).toMatchObject({ code: 'APOLLON_CH', mode: 'TEST' });
    await expect(LM.setDigitisationApollonLive(null, { market: 'CH', live: true, confirm: 'LIVE CH' }, ctx('admin'))).rejects.toThrow("Apollon's live Stripe key");

    // Live key installed: still closed - for admins too - until activation. The key alone opens nothing.
    process.env.STRIPE_APOLLON_CH_SECRET_KEY = 'sk_live_apollon';
    clearMerchantAccountCache();
    for (const who of ['customer', 'admin']) {
      const checkout = await Q.digitisationCheckout(null, { input: chInput() }, ctx(who));
      expect(checkout).toMatchObject({ available: false, seller: null });
    }
    await expect(LM.setDigitisationApollonLive(null, { market: 'CH', live: true }, ctx('admin'))).rejects.toThrow('Type "LIVE CH"');
    await expect(LM.setDigitisationApollonLive(null, { market: 'CH', live: true, confirm: 'LIVE CH' }, ctx('customer'))).rejects.toThrow();
    const status = await LM.setDigitisationApollonLive(null, { market: 'CH', live: true, confirm: 'LIVE CH' }, ctx('admin'));
    expect(status).toMatchObject({ stripeMode: 'LIVE', markets: ['CH'], liveMarkets: ['CH'] });
    expect(await prisma.adminAuditLog.count({ where: { action: 'ch-pilot-live-markets' } })).toBe(1);
    expect((await Q.digitisationCheckout(null, { input: chInput() }, ctx('customer'))).seller).toMatchObject({ code: 'APOLLON_CH', mode: 'LIVE' });
    // The activation is bound to the credentials it was made with: a new
    // EasyPost live key (or Stripe key, account, webhook secret) closes the
    // market until an admin activates it again - nothing opens by itself.
    expect(JSON.stringify(await prisma.adminSetting.findUnique({ where: { key: 'digitisation.chPilot.liveCredentials' } }))).not.toContain('EZAK_fixture');
    process.env.EASYPOST_API_KEY = 'EZAK_rotated';
    const rotated = await Q.digitisationCheckout(null, { input: chInput() }, ctx('customer'));
    expect(rotated).toMatchObject({ available: false, seller: null });
    expect((await (digitisationLabResolvers.Query as any).digitisationChPilotStatus(null, {}, ctx('admin'))).problems.join(' ')).toContain('live credentials changed since activation');
    process.env.EASYPOST_API_KEY = 'EZAK_fixture';
    expect((await Q.digitisationCheckout(null, { input: chInput() }, ctx('customer'))).seller).toMatchObject({ code: 'APOLLON_CH', mode: 'LIVE' });
  });

  // ── Quote before charging ─────────────────────────────────────────────────
  let first = '';
  it('quotes the exact shipment on the route before checkout', async () => {
    const { options } = await quote({ ...chBasket(), pickupAddress: chAddress });
    expect(options.problems).toEqual([]);
    const [inbound] = options.inbound;
    expect(inbound).toMatchObject({ leg: 'INBOUND', carrier: 'SwissPost', service: 'PostPacPriority', rawCents: 1050, rawCurrency: 'CHF', currency: 'CHF', dropOffCarrier: 'Swiss Post', dropOffUrl: 'https://places.post.ch/?q=8001' });
    // The carrier price as quoted: same currency, no buffer.
    expect(inbound.amountCents).toBe(1050);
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

  it('sells a Swiss order on the ACS channel (seller BMMG) with the quoted label and no pickup day', async () => {
    const checkout = await Q.digitisationCheckout(null, { input: chInput() }, ctx('customer'));
    // BMMG sells every order under its terms; customers see the brand only.
    expect(checkout.seller).toMatchObject({ code: 'APOLLON_CH', legalName: 'Bruneau Music & Media Group LLC', storefront: 'MyMusic.Coach', policyKind: 'DIGITISATION_TERMS', policyVersion: 1, deliveryMethod: 'DROP_OFF' });
    expect(checkout.pickupDates).toBeUndefined();
    // BMMG's terms are required; the former Swiss pilot terms do not stand in for them.
    await expect(place({ ...chInput(), acceptedPolicyIds: [policies.CH_PILOT_TERMS, policies.USAGE_STORAGE_POLICY] })).rejects.toThrow('Please accept');

    const started = await place(chInput());
    first = started.number;
    expect(started.checkoutUrl).toContain('apollon');
    expect(llc.calls.sessions).toHaveLength(0);
    const params = apollon.calls.sessions[0];
    expect(params.metadata).toMatchObject({ type: 'digitisation', merchant: 'APOLLON_CH', orderNumber: first, userId: users.customer.id });
    expect(params.expires_at).toBeGreaterThan(Date.now() / 1000 + 29 * 60);
    expect(params.line_items.map((line: any) => line.price_data.product_data.name).join(' | ')).toMatch(/Prepaid label to our studio .*\| Return postage for your originals/);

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
    expect(mails[0].html).toContain('MyMusic.Coach');
    expect(mails[0].html).not.toMatch(/Apollon|Bruneau/);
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
    // A leg quoted in another mode than the payment: refused, nothing charged.
    const current = (await order(started.number)).quote as any;
    await prisma.digitisationOrder.update({ where: { id: row.id }, data: { quote: { ...current, shipping: { ...current.shipping, inbound: { ...current.shipping.inbound, mode: current.sellerMode === 'LIVE' ? 'TEST' : 'LIVE', expiresAt: new Date(Date.now() + 120 * 60_000).toISOString() } } } } });
    await expect(M.payDigitisationOrder(null, { number: started.number }, ctx('customer'))).rejects.toThrow('quoted in another payment mode');
    // The requote lands on another carrier account of the route: refused, never substituted.
    await prisma.digitisationOrder.update({ where: { id: row.id }, data: { quote: { ...current, shipping: { ...current.shipping, inbound: { ...current.shipping.inbound, carrierAccountId: 'ca_swisspost_old', expiresAt: ago(1).toISOString() } } } } });
    await expect(M.payDigitisationOrder(null, { number: started.number }, ctx('customer'))).rejects.toThrow('shipping price has changed');
    await prisma.digitisationRateQuote.updateMany({ data: { expiresAt: ago(1) } });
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

  it('links an order and its recordings both ways, only for the customer, and lets a quality request point at them', async () => {
    const LQ = libraryResolvers.Query as any;
    const LI = libraryResolvers.LibraryItem as any;
    const RQ2 = libraryRecordingResolvers.Query as any;
    const SM = supportResolvers.Mutation as any;
    const SQ = supportResolvers.Query as any;
    const view = await Q.digitisationOrder(null, { number: first }, ctx('customer'));
    const itemId = view.recordings[0].id;
    const item = await prisma.libraryItem.findUniqueOrThrow({ where: { id: itemId } });

    // Library > My recordings: the order's recordings, also narrowed to the order.
    const mine = await LQ.myPrivateLibraryItems(null, { page: 1, limit: 50 }, ctx('customer'));
    expect(mine.nodes.map((node: any) => node.id)).toContain(itemId);
    const ofOrder = await LQ.myPrivateLibraryItems(null, { page: 1, limit: 50, orderNumber: first }, ctx('customer'));
    expect(ofOrder.nodes.map((node: any) => node.id)).toEqual([itemId]);
    expect((await LQ.myPrivateLibraryItems(null, { page: 1, limit: 50, orderNumber: first }, ctx('other'))).nodes).toEqual([]);
    expect((await LQ.myPrivateLibraryItems(null, { page: 1, limit: 50 }, ctx('other'))).nodes).toEqual([]);

    // The recording names its order - to the customer and admins only.
    expect(await LI.fromOrder(item, {}, ctx('customer'))).toEqual({ number: first, statusLabel: expect.any(String) });
    expect(await LI.fromOrder(item, {}, ctx('admin'))).toMatchObject({ number: first });
    expect(await LI.fromOrder(item, {}, ctx('other'))).toBeNull();
    expect(await LI.fromOrder(item, {}, { prisma, user: null })).toBeNull();

    // An admin's own "My recordings" (teacher dashboard) never lists a
    // customer's digitised recordings.
    const adminOwn = await RQ2.myLibraryRecordings(null, {}, ctx('admin'));
    expect(adminOwn.map((own: any) => own.id)).not.toContain(itemId);

    // A quality request points at the recording and where the problem is.
    await expect(
      SM.createSupportTicket(null, { input: { type: 'QUALITY', subject: 'Click', body: 'A click.', orderNumber: first, recordings: [{ itemId, at: '1:23', note: 'loud click' }] } }, ctx('other')),
    ).rejects.toThrow();
    await expect(
      SM.createSupportTicket(null, { input: { type: 'QUALITY', subject: 'Click', body: 'A click.', orderNumber: first, recordings: [{ itemId }, { itemId: 'someone-elses-item' }] } }, ctx('customer')),
    ).rejects.toThrow('does not belong to this order');
    await expect(
      SM.createSupportTicket(null, { input: { type: 'QUALITY', subject: 'Click', body: 'A click.', recordings: [{ itemId }] } }, ctx('customer')),
    ).rejects.toThrow('Choose the order');
    const created = await SM.createSupportTicket(null, { input: { type: 'QUALITY', subject: 'Click on side A', body: 'There is a click.', orderNumber: first, recordings: [{ itemId, at: '1:23', note: 'loud click' }] } }, ctx('customer'));
    const ticket = await SQ.supportTicket(null, { number: created.number }, ctx('admin'));
    expect(ticket.messages[0].recordings).toEqual([{ itemId, title: item.title, at: '1:23', note: 'loud click' }]);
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

  // ── Own carrier (user decision 2026-12-20) ────────────────────────────────
  it('sells an order without our labels: no shipping lines, no insurance, no label job', async () => {
    const input = { ...chInput(), inboundShipping: 'OWN', returnShipping: 'OWN' };
    const checkout = await Q.digitisationCheckout(null, { input }, ctx('customer'));
    expect(checkout).toMatchObject({ problems: [], inboundShipping: 'OWN', returnShipping: 'OWN', ownCrossBorder: false, customsDeclaration: false });
    // Which of our labels the checkout may offer (it starts on the own way where not).
    expect(typeof checkout.labelInboundAvailable).toBe('boolean');
    expect(typeof checkout.labelReturnAvailable).toBe('boolean');
    expect(checkout.lines.map((line: any) => line.sku)).not.toEqual(expect.arrayContaining(['SHIPPING_INBOUND']));
    expect(checkout.lines.map((line: any) => line.sku).filter((sku: string) => sku.startsWith('SHIPPING_'))).toEqual([]);
    const options = await Q.digitisationShippingOptions(null, { input }, ctx('customer'));
    expect(options.inbound).toEqual([]);
    expect(options.returnOptions).toEqual([]);
    await expect(Q.digitisationCheckout(null, { input: { ...input, declaredValueCents: 20000, insured: true } }, ctx('customer'))).rejects.toThrow('insure the parcel with them');
    await expect(Q.digitisationCheckout(null, { input: { ...input, inboundShipping: 'COURIER' } }, ctx('customer'))).rejects.toThrow('our prepaid label or your own carrier');

    const created = ep.calls.created.length;
    const started = await M.createDigitisationOrder(null, { input }, ctx('customer'));
    ownNumber = started.number;
    expect(ep.calls.created.length).toBe(created);
    const row = await order(ownNumber);
    expect(row).toMatchObject({ deliveryMethod: 'OWN_CARRIER', returnMethod: 'OWN_LABEL', status: 'PENDING_PAYMENT' });
    expect((row.quote as any).shipping).toMatchObject({ method: 'OWN_CARRIER', returnMethod: 'OWN_LABEL', inbound: null, return: null });
    expect(row.lines.map((line) => line.sku).filter((sku) => sku.startsWith('SHIPPING_') || sku === 'INSURANCE')).toEqual([]);
    expect(row.events.find((e) => e.type === 'CREATED')?.message).toContain('carrier of your choice');
    // The shipping choice is fixed with the order, like the merchant.
    await expect(prisma.digitisationOrder.update({ where: { id: row.id }, data: { returnMethod: 'LABEL' } })).rejects.toThrow();
    await expect(prisma.digitisationOrder.update({ where: { id: row.id }, data: { deliveryMethod: 'DROP_OFF' } })).rejects.toThrow();
    // No lab address before payment.
    expect(await sendTo(await Q.digitisationOrder(null, { number: ownNumber }, ctx('customer')))).toBeNull();
  });

  it('waits for the customer\'s parcel after payment and sends the lab address', async () => {
    await pay(apollon, ownNumber, SECRETS.apollon);
    await runDropOffLabels(prisma);
    const row = await order(ownNumber);
    expect(row.status).toBe('AWAITING_PARCEL');
    expect(row.shipments).toEqual([]);
    const mails = await prisma.mailOutboxMessage.findMany({ where: { subject: { contains: ownNumber } } });
    expect(mails.map((mail) => mail.subject)).toEqual([`Your digitisation order ${ownNumber} is confirmed - please send your parcel`]);
    expect(mails[0].html).toContain('Laborweg 1');
    expect(mails[0].html).toContain(`Order ${ownNumber}`);
    expect(mails[0].html).not.toMatch(/Apollon|Bruneau/);
    const view = await Q.digitisationOrder(null, { number: ownNumber }, ctx('customer'));
    expect(await sendTo(view)).toEqual(expect.arrayContaining([`Order ${ownNumber}`, 'Laborweg 1', '8005 Zürich', 'Switzerland']));
    expect(view).toMatchObject({ statusLabel: 'Waiting for your parcel', canCancel: true, canReportShipment: true, canUploadReturnLabel: true, returnMethod: 'OWN_LABEL' });
    expect(view.steps).toContain('AWAITING_PARCEL');
    expect(view.steps).not.toContain('LABEL_READY');
  });

  it('takes the carrier and tracking number from the customer, optional and only from them', async () => {
    await expect(M.reportDigitisationShipment(null, { number: ownNumber, carrier: 'DPD' }, ctx('other'))).rejects.toThrow('Order not found');
    await expect(M.reportDigitisationShipment(null, { number: first, carrier: 'DPD' }, ctx('customer'))).rejects.toThrow('our prepaid label');
    let view = await M.reportDigitisationShipment(null, { number: ownNumber }, ctx('customer'));
    expect(view.status).toBe('IN_TRANSIT');
    expect(view.canCancel).toBe(false);
    view = await M.reportDigitisationShipment(null, { number: ownNumber, carrier: '  DPD  ', trackingNumber: '0123 4567' }, ctx('customer'));
    expect(view.ownShipment).toMatchObject({ carrier: 'DPD', trackingNumber: '0123 4567' });
    expect(view.events.filter((e: any) => e.type === 'IN_TRANSIT').pop().message).toContain('DPD, tracking 0123 4567');
  });

  it('asks for the customer\'s return label and hands the originals over on it', async () => {
    await LM.receiveDigitisationParcel(null, { number: ownNumber, itemCount: 2 }, ctx('admin'));
    await expect(M.reportDigitisationShipment(null, { number: ownNumber, carrier: 'DPD' }, ctx('customer'))).rejects.toThrow('already arrived');
    await LM.advanceDigitisationOrder(null, { number: ownNumber, status: 'IN_PROGRESS' }, ctx('admin'));
    await LM.addDigitisationRecording(null, { number: ownNumber, input: { title: 'Tape', tracks: [{ fileUrl: 'local://upload/own' }] } }, ctx('admin'));
    let view = await LM.advanceDigitisationOrder(null, { number: ownNumber, status: 'FILES_READY' }, ctx('admin'));
    expect(view.events.some((e: any) => e.type === 'RETURN_LABEL_NEEDED')).toBe(true);
    expect((await prisma.mailOutboxMessage.findMany({ where: { subject: { contains: ownNumber } } })).map((mail) => mail.subject)).toContain(`Your return label, please - order ${ownNumber}`);
    const created = ep.calls.created.length;
    await expect(M.buyDigitisationReturnLabel(null, { number: ownNumber }, ctx('admin'))).rejects.toThrow('own return label');
    await expect(LM.handOverDigitisationReturn(null, { number: ownNumber }, ctx('admin'))).rejects.toThrow('not uploaded');
    await expect(LM.handOverDigitisationReturn(null, { number: first }, ctx('admin'))).rejects.toThrow('our return label');
    expect(ep.calls.created.length).toBe(created);

    // The label file goes through the support-attachment checks (faked here).
    const support = require('../resolvers/support');
    const store = jest.spyOn(support, 'storeAttachments').mockResolvedValue([{ name: 'label.pdf', sha256: 'b'.repeat(64), contentType: 'application/pdf', size: 1234 }] as any);
    await expect(M.uploadDigitisationReturnLabel(null, { number: ownNumber, file: { fileUrl: 'local://upload/label' } }, ctx('other'))).rejects.toThrow('Order not found');
    await expect(M.uploadDigitisationReturnLabel(null, { number: first, file: { fileUrl: 'local://upload/label' } }, ctx('customer'))).rejects.toThrow('nothing to upload');
    view = await M.uploadDigitisationReturnLabel(null, { number: ownNumber, file: { fileUrl: 'local://upload/label', name: 'label.pdf' }, carrier: 'DHL', trackingNumber: 'JD0001' }, ctx('customer'));
    store.mockRestore();
    expect(view.returnLabel).toMatchObject({ name: 'label.pdf', carrier: 'DHL', trackingNumber: 'JD0001', url: expect.stringMatching(/return-label\?t=/) });
    expect((await Q.digitisationOrder(null, { number: ownNumber }, ctx('admin'))).returnLabel.url).toMatch(/return-label\?t=/);
    const { verifyLinkToken } = await import('../lib/signedLinks');
    const row = await order(ownNumber);
    expect(verifyLinkToken('return-label', row.id, new URL(view.returnLabel.url, 'https://x').searchParams.get('t'))).toBe(true);
    expect(verifyLinkToken('return-label', row.id, undefined)).toBe(false);

    view = await LM.handOverDigitisationReturn(null, { number: ownNumber }, ctx('admin'));
    expect(view.status).toBe('COMPLETED');
    expect(view.shipments).toEqual([]);
    expect(view.events.filter((e: any) => e.type === 'RETURN_SHIPPED').pop().message).toContain('DHL with your label (tracking JD0001)');
    expect(view.canUploadReturnLabel).toBe(false);
  });

  it('mixes the legs: own carrier to us, our prepaid label back', async () => {
    const input = { ...chInput(), inboundShipping: 'OWN', returnShipping: 'LABEL' };
    const { options } = await quote(input);
    expect(options.inbound).toEqual([]);
    expect(options.returnOptions.length).toBeGreaterThan(0);
    const started = await M.createDigitisationOrder(null, { input: { ...input, returnRateId: options.returnOptions[0].id } }, ctx('customer'));
    const row = await order(started.number);
    expect(row).toMatchObject({ deliveryMethod: 'OWN_CARRIER', returnMethod: 'LABEL' });
    expect((row.quote as any).shipping).toMatchObject({ inbound: null, return: { routeId: 'route-ch-ret' } });
    expect(row.lines.map((line) => line.sku)).toContain('SHIPPING_RETURN');
    expect(row.lines.map((line) => line.sku)).not.toContain('SHIPPING_INBOUND');
    await expect(M.createDigitisationOrder(null, { input }, ctx('customer'))).rejects.toThrow('Get the price for the return');
  });

  // ── Cross-border: customs papers and import charges ───────────────────────
  it('ships DE -> CH with customs paperwork and import charges kept apart from transport', async () => {
    for (const direction of ['INBOUND', 'RETURN']) {
      await RM.updateDigitisationRoute(null, { market: 'DE', direction, input: { ...upsImport, ...(direction === 'RETURN' ? { dropOff: null, customs: JSON.stringify({ RETURN: deReentry }) } : {}) } }, ctx('admin'));
    }
    const route = (await RQ.digitisationRoutes(null, {}, ctx('admin'))).find((r: any) => r.market === 'DE' && r.direction === 'INBOUND');
    expect(route).toMatchObject({ crossBorder: true, customs: { RETURN: { procedure: chImport().RETURN.procedure, payer: 'CUSTOMER_AT_CHECKOUT' }, NO_RETURN: { procedure: 'Definitive import, DAP' } } });
    expect(route.checks.map((c: any) => c.name)).toEqual(['RATE', 'LABEL', 'DROPOFF', 'INVOICE', 'CUSTOMS_RETURN', 'CUSTOMS_NO_RETURN']);
    await passChecks('DE', 'INBOUND', 3200, 'CHF');
    await passChecks('DE', 'RETURN', 3200, 'CHF');

    const basket = { country: 'DE', lines: [{ sku: 'CASSETTE', quantity: 2 }], originals: 'RETURN', insured: false };
    const input = { ...basket, declaredValueCents: 20000, pickupAddress: deAddress, acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] };
    // The customs declaration needs a value.
    expect((await quote({ ...input, declaredValueCents: 0 })).options.problems).toContain('Enter the value of your recordings: it goes on the customs declaration.');
    const { options, ids } = await quote(input);
    // Swiss-billed import service: quoted in CHF, charged in EUR.
    expect(options.inbound[0]).toMatchObject({ carrier: 'UPS', service: 'Standard', rawCents: 3200, rawCurrency: 'CHF', currency: 'EUR' });
    const sent = ep.calls.created.filter((entry) => entry.from.zip === '10115').pop();
    expect(sent).toMatchObject({ carrierAccounts: ['ca_ups_apollon'], options: { incoterm: 'DAP' }, customs: { contents_type: 'other', customs_items: [expect.objectContaining({ quantity: 2, origin_country: 'DE' })] } });
    // Originals coming back: declared for temporary importation.
    expect(sent.customs.contents_explanation).toBe('Customer-owned sound recordings sent for digitisation, to be returned. Temporary importation for processing (inward processing), DAP');

    const checkout = await Q.digitisationCheckout(null, { input: { ...input, ...ids } }, ctx('customer'));
    expect(checkout.extraLines.map((line: any) => line.sku)).toEqual(['SHIPPING_INBOUND', 'SHIPPING_RETURN', 'IMPORT_CHARGES', 'IMPORT_BROKERAGE']);
    const line = (sku: string) => checkout.extraLines.find((entry: any) => entry.sku === sku);
    // 8.1% of EUR 200 on one line, CHF 15 brokerage at the fallback rate (0.94 CHF/EUR) on another.
    expect(line('IMPORT_CHARGES').totalCents).toBe(1620);
    expect(line('IMPORT_BROKERAGE').totalCents).toBe(Math.ceil(1500 / 0.94));
    expect(checkout.importCharges.map((c: any) => [c.leg, c.customsCase, c.payer, c.charged, c.dutyCents, c.taxCents])).toEqual([
      ['INBOUND', 'RETURN', 'CUSTOMER_AT_CHECKOUT', true, 0, 1620],
      ['RETURN', 'RETURN', 'CUSTOMER_ON_DELIVERY', false, 0, 3800],
    ]);

    // Originals that stay: a definitive import - its own declaration and charges.
    const kept = { ...input, originals: 'DONATE' };
    const keptQuote = await quote(kept);
    expect(keptQuote.ids.inboundRateId).not.toBe(ids.inboundRateId);
    const keptSent = ep.calls.created.filter((entry) => entry.from.zip === '10115').pop();
    expect(keptSent.customs.contents_explanation).toBe('Customer-owned sound recordings sent for digitisation, not to be returned (donated or recycled). Definitive import, DAP');
    const keptCheckout = await Q.digitisationCheckout(null, { input: { ...kept, ...keptQuote.ids } }, ctx('customer'));
    expect(keptCheckout.importCharges).toEqual([expect.objectContaining({ leg: 'INBOUND', customsCase: 'NO_RETURN', procedure: 'Definitive import, DAP', taxCents: 1620, brokerageCents: Math.ceil(1800 / 0.94) })]);
    // A quote made for the returned case cannot be used for the kept one.
    await expect(M.createDigitisationOrder(null, { input: { ...kept, ...ids } }, ctx('customer'))).rejects.toThrow();
    expect(checkout.seller.code).toBe('LLC');

    const started = await M.createDigitisationOrder(null, { input: { ...input, ...ids } }, ctx('customer'));
    const session = llc.calls.sessions.pop();
    expect(session.line_items.map((entry: any) => entry.price_data.product_data.name)).toEqual(expect.arrayContaining([expect.stringContaining('Estimated import charges'), expect.stringContaining('Estimated customs clearance')]));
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
    expect(checkout.problems).toContain('Our prepaid label is not available in Switzerland yet. To send us your parcel, choose "My own carrier" - or contact us.');
    // With their own carrier the customer can still order (user decision 2026-12-20).
    const own = await Q.digitisationCheckout(null, { input: { ...chInput(), inboundShipping: 'OWN' } }, ctx('customer'));
    expect(own.problems).toEqual([]);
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
  it('keeps US -> CH closed without a customs treatment, and each customs option closed until confirmed', async () => {
    await RM.updateDigitisationRoute(null, { market: 'US', direction: 'INBOUND', input: { ...upsUs, customs: null } }, ctx('admin'));
    const bare = (await RQ.digitisationRoutes(null, {}, ctx('admin'))).find((r: any) => r.market === 'US' && r.direction === 'INBOUND');
    expect(bare).toMatchObject({ labCode: 'CH', crossBorder: true, enabled: false });
    expect(bare.blockers).toContain('Cross-border: no customs treatment is set for either case (originals returned, no return).');
    // Even with rate, label, drop-off and invoice passed.
    await expect(passChecks('US', 'INBOUND', 6400, 'CHF')).rejects.toThrow('no customs treatment');
    // Only the returned case set and cleared: the route opens for that option alone.
    await RM.updateDigitisationRoute(null, { market: 'US', direction: 'INBOUND', input: { ...upsUs, customs: JSON.stringify({ RETURN: chImport().RETURN }) } }, ctx('admin'));
    expect((await passChecks('US', 'INBOUND', 6400, 'CHF')).enabled).toBe(true);
    const donate = await Q.digitisationCheckout(null, { input: { country: 'US', lines: [{ sku: 'CASSETTE', quantity: 1 }], originals: 'DONATE', declaredValueCents: 10000, insured: false } }, ctx('customer'));
    expect(donate.problems).toContain('Donating or recycling the originals is not available for parcels from United States yet - choose to get them back, or contact us.');
    // The no-return treatment set but its clearance not run: still closed.
    await RM.updateDigitisationRoute(null, { market: 'US', direction: 'INBOUND', input: upsUs }, ctx('admin'));
    const route = (await RQ.digitisationRoutes(null, {}, ctx('admin'))).find((r: any) => r.market === 'US' && r.direction === 'INBOUND');
    expect(route.enabled).toBe(false);
    expect(route.customsStatus).toEqual([
      { customsCase: 'RETURN', open: false, openForWetCleaned: false, reason: 'NOT_CONFIRMED' },
      { customsCase: 'NO_RETURN', open: false, openForWetCleaned: false, reason: 'NOT_CONFIRMED' },
    ]);
    // Charges not stated are refused, not taken as zero.
    await expect(RM.updateDigitisationRoute(null, { market: 'US', direction: 'INBOUND', input: { ...upsUs, customs: JSON.stringify({ NO_RETURN: { ...chImport().NO_RETURN, brokerageCents: null } }) } }, ctx('admin'))).rejects.toThrow('a missing charge is not zero');
  });

  it('ships US -> CH with customs paperwork, sold and refunded by the LLC on the shared account', async () => {
    await RM.updateDigitisationRoute(null, { market: 'US', direction: 'INBOUND', input: upsUs }, ctx('admin'));
    await passChecks('US', 'INBOUND', 6400, 'CHF');
    const input = { country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 1 }], originals: 'DONATE', pickupAddress: usAddress, declaredValueCents: 10000, insured: false, acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] };
    expect((await quote({ ...input, declaredValueCents: 0 })).options.problems).toContain('Enter the value of your recordings: it goes on the customs declaration.');
    // The return is optional: while CH -> US is off, only donation or recycling.
    // One message for the unavailable return, none about its customs on top.
    const returnProblems = (await quote({ ...input, originals: 'RETURN' })).options.problems;
    expect(returnProblems).toContain('Our prepaid return label is not available for United States yet. To get your originals back, choose "My own prepaid label" - or choose donation or recycling.');
    expect(returnProblems.join(' ')).not.toContain('Returning originals to United States is not available');

    const { options, ids } = await quote(input);
    // Swiss-billed import service, quoted in CHF, charged in USD; the decoy and UPS Standard are ignored.
    expect(options.inbound).toHaveLength(1);
    expect(options.inbound[0]).toMatchObject({ carrier: 'UPS', service: 'Expedited', rawCents: 6400, rawCurrency: 'CHF', currency: 'USD' });
    const sent = ep.calls.created.filter((entry) => entry.from.zip === '10001').pop();
    expect(sent).toMatchObject({ to: { zip: '8005', country: 'CH' }, carrierAccounts: ['ca_ups_apollon'], options: { incoterm: 'DAP' }, customs: { customs_items: [expect.objectContaining({ origin_country: 'US' })] } });

    const checkout = await Q.digitisationCheckout(null, { input: { ...input, ...ids } }, ctx('customer'));
    expect(checkout.customsDeclaration).toBe(true);
    // Donated: a definitive Swiss import - 8.1% of USD 100 and CHF 18 brokerage, on separate lines.
    expect(checkout.extraLines.map((line: any) => [line.sku, line.totalCents])).toEqual([['SHIPPING_INBOUND', expect.any(Number)], ['IMPORT_CHARGES', 810], ['IMPORT_BROKERAGE', expect.any(Number)]]);
    expect(checkout.importCharges).toEqual([expect.objectContaining({ leg: 'INBOUND', customsCase: 'NO_RETURN', procedure: 'Definitive import, DAP', dutyCents: 0, taxCents: 810, payer: 'CUSTOMER_AT_CHECKOUT', charged: true })]);
    expect(checkout.seller).toMatchObject({ code: 'LLC', legalName: 'Bruneau Music & Media Group LLC', policyKind: 'DIGITISATION_TERMS', deliveryMethod: 'DROP_OFF' });
    expect(checkout.policies.map((doc: any) => doc.kind)).not.toContain('CH_PILOT_TERMS');

    const apollonSessions = apollon.calls.sessions.length;
    const started = await M.createDigitisationOrder(null, { input: { ...input, ...ids } }, ctx('customer'));
    expect(apollon.calls.sessions.length).toBe(apollonSessions);
    const params = llc.calls.sessions[llc.calls.sessions.length - 1];
    expect(params.metadata).toMatchObject({ merchant: 'LLC', orderNumber: started.number });
    expect(params.line_items[0].price_data.currency).toBe('usd');
    expect(params.line_items.map((line: any) => line.price_data.product_data.name)).toEqual(expect.arrayContaining([expect.stringContaining('Estimated import charges'), expect.stringContaining('Estimated customs clearance')]));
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

  it('offers the optional CH -> US return only with the US re-entry verified, never assumed duty-free, and not for wet-cleaned records until confirmed', async () => {
    // No duty and no tax without naming the exemption and its conditions: refused.
    const { exemption, conditions, ...bareFree } = usReentry;
    expect(exemption).toBe('HTSUS 9801.00.10');
    await expect(RM.updateDigitisationRoute(null, { market: 'US', direction: 'RETURN', input: { ...upsUs, dropOff: null, customs: JSON.stringify({ RETURN: bareFree }) } }, ctx('admin'))).rejects.toThrow('duty-free treatment is not assumed');
    await RM.updateDigitisationRoute(null, { market: 'US', direction: 'RETURN', input: { ...upsUs, dropOff: null, customs: JSON.stringify({ RETURN: usReentry }) } }, ctx('admin'));
    let route = (await RQ.digitisationRoutes(null, {}, ctx('admin'))).find((r: any) => r.market === 'US' && r.direction === 'RETURN');
    expect(route.checks.map((c: any) => c.name)).toEqual(['RATE', 'LABEL', 'INVOICE', 'CUSTOMS_RETURN']);
    // A clearance whose 9801.00.10 conditions are not evidenced fails, and duty actually assessed exceeds the estimate.
    const evidence = { mode: 'LIVE', entryRef: 'US-ENTRY-1', evidence: 'CBP entry summary', procedure: usReentry.procedure, payer: 'CUSTOMER_ON_DELIVERY', currency: 'USD', declaredValueCents: 10000, dutyCents: 0, taxCents: 0, brokerageCents: 2500 };
    route = await RM.recordDigitisationRouteCheck(null, { market: 'US', direction: 'RETURN', check: 'CUSTOMS_RETURN', input: { ...evidence, conditionsMet: false } }, ctx('admin'));
    expect(route.checks.find((c: any) => c.name === 'CUSTOMS_RETURN')).toMatchObject({ passed: false, reasons: [expect.stringContaining('HTSUS 9801.00.10 are not shown to be met')] });
    route = await RM.recordDigitisationRouteCheck(null, { market: 'US', direction: 'RETURN', check: 'CUSTOMS_RETURN', input: { ...evidence, dutyCents: 320, conditionsMet: true } }, ctx('admin'));
    expect(route.checks.find((c: any) => c.name === 'CUSTOMS_RETURN')).toMatchObject({ passed: false, reasons: [expect.stringContaining('exceed the estimate')] });
    await expect(RM.setDigitisationRouteEnabled(null, { market: 'US', direction: 'RETURN', enabled: true }, ctx('admin'))).rejects.toThrow('CUSTOMS_RETURN check did not pass');
    await passChecks('US', 'RETURN', 6400, 'CHF');
    // Vinyl is wet-cleaned: neither the Swiss temporary import nor the US re-entry is confirmed for it.
    const vinyl = { country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 1 }], originals: 'RETURN', pickupAddress: usAddress, declaredValueCents: 10000, insured: false, acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] };
    const closed = await Q.digitisationCheckout(null, { input: vinyl }, ctx('customer'));
    expect(closed.problems).toContain('We cannot send wet-cleaned records back to United States yet: their customs treatment is not confirmed. Choose donation or recycling, or order the vinyl separately.');
    expect((await Q.digitisationCheckout(null, { input: { ...vinyl, originals: 'DONATE' } }, ctx('customer'))).problems).toEqual([]);
    // Cassettes are not cleaned: the confirmed treatments apply.
    const input = { ...vinyl, lines: [{ sku: 'CASSETTE', quantity: 1 }] };
    const { options, ids } = await quote(input);
    expect(options.problems).toEqual([]);
    const back = ep.calls.created.filter((entry) => entry.from.zip === '8005' && entry.to.zip === '10001').pop();
    expect(back).toMatchObject({ to: { country: 'US' }, customs: { contents_type: 'returned_goods', contents_explanation: expect.stringContaining('HTSUS 9801.00.10'), customs_items: [expect.anything()] } });
    // Inbound for originals that come back: temporary importation into Switzerland.
    const inbound = ep.calls.created.filter((entry) => entry.from.zip === '10001').pop();
    expect(inbound.customs.contents_explanation).toContain('to be returned. Temporary importation');
    const checkout = await Q.digitisationCheckout(null, { input: { ...input, ...ids } }, ctx('customer'));
    expect(checkout.extraLines.map((line: any) => line.sku)).toEqual(['SHIPPING_INBOUND', 'SHIPPING_RETURN', 'IMPORT_CHARGES', 'IMPORT_BROKERAGE']);
    expect(checkout.importCharges.map((c: any) => [c.leg, c.customsCase, c.payer, c.charged, c.dutyCents, c.taxCents, c.brokerageCents])).toEqual([
      ['INBOUND', 'RETURN', 'CUSTOMER_AT_CHECKOUT', true, 0, 810, expect.any(Number)],
      // US brokerage on re-entry is shown, paid on delivery - not zero.
      ['RETURN', 'RETURN', 'CUSTOMER_ON_DELIVERY', false, 0, 0, 2500],
    ]);

    // Wet-cleaned records open only once a treatment covers them and a clearance with such records confirms it.
    for (const [direction, treatment] of [['INBOUND', { ...chImport(), RETURN: { ...chImport().RETURN, wetCleaned: true } }], ['RETURN', { RETURN: { ...usReentry, wetCleaned: true } }]] as const) {
      await RM.updateDigitisationRoute(null, { market: 'US', direction, input: { ...upsUs, ...(direction === 'RETURN' ? { dropOff: null } : {}), customs: JSON.stringify(treatment) } }, ctx('admin'));
      await passChecks('US', direction, 6400, 'CHF');
    }
    // Cleared without wet-cleaned records in the parcel: still closed for vinyl.
    expect((await Q.digitisationCheckout(null, { input: vinyl }, ctx('customer'))).problems).toContain('We cannot send wet-cleaned records back to United States yet: their customs treatment is not confirmed. Choose donation or recycling, or order the vinyl separately.');
    for (const direction of ['INBOUND', 'RETURN']) {
      const route = (await RQ.digitisationRoutes(null, {}, ctx('admin'))).find((r: any) => r.market === 'US' && r.direction === direction);
      const t = route.customs.RETURN;
      await RM.recordDigitisationRouteCheck(null, {
        market: 'US',
        direction,
        check: 'CUSTOMS_RETURN',
        input: { mode: 'LIVE', entryRef: `ENTRY-US-${direction}-VINYL`, evidence: 'Parcel with wet-cleaned LPs; broker confirmation (fixture)', procedure: t.procedure, payer: t.payer, currency: t.currency, declaredValueCents: 10000, dutyCents: Math.round(100 * t.dutyPercent), taxCents: Math.round(100 * t.taxPercent), brokerageCents: t.brokerageCents, conditionsMet: true, wetCleaned: true },
      }, ctx('admin'));
    }
    expect((await Q.digitisationCheckout(null, { input: vinyl }, ctx('customer'))).problems).toEqual([]);
  });

  // ── Apollon as seller for every pilot origin, prepared in TEST mode ───────
  const marketAddress: Record<string, any> = {
    DE: deAddress,
    FR: { name: 'Nadia Boulanger', street1: '1 Rue de Rivoli', postalCode: '75001', city: 'Paris', country: 'FR', phone: '+33 1 23 45 67 89' },
    GB: { name: 'Edward Elgar', street1: '1 High Street', postalCode: 'WR1 2AA', city: 'Worcester', country: 'GB', phone: '+44 1905 000000' },
    US: usAddress,
  };
  const marketCurrency: Record<string, string> = { DE: 'EUR', FR: 'EUR', GB: 'GBP', US: 'USD' };
  const apollonInput = (market: string, originals = 'DONATE') => ({
    country: market,
    lines: [{ sku: 'CASSETTE', quantity: 1 }],
    originals,
    pickupAddress: marketAddress[market],
    declaredValueCents: 10000,
    insured: false,
    acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY],
  });

  it('lists DE, FR, GB and US as pilot markets: admin test orders on the TEST key, closed to the public - never the LLC', async () => {
    const existing = await prisma.digitisationOrder.findMany({ where: { country: { not: 'CH' } }, select: { number: true, merchant: true, merchantAccountRef: true } });
    expect(existing.length).toBeGreaterThan(0);
    expect(existing.every((row) => row.merchant === 'LLC' && row.merchantAccountRef === null)).toBe(true);

    await LM.setDigitisationChPilot(null, { enabled: true }, ctx('admin'));
    await expect(LM.setDigitisationApollonMarkets(null, { markets: ['IT'] }, ctx('customer'))).rejects.toThrow();
    await expect(LM.setDigitisationApollonMarkets(null, { markets: ['IT'] }, ctx('admin'))).rejects.toThrow('Not a pilot origin');
    // Listing works whatever key is installed: the key does not decide the seller.
    const listed = await LM.setDigitisationApollonMarkets(null, { markets: ['US', 'DE', 'FR', 'GB'] }, ctx('admin'));
    expect(listed).toMatchObject({ enabled: true, stripeMode: 'LIVE', markets: ['CH', 'DE', 'FR', 'GB', 'US'], liveMarkets: ['CH'] });
    expect(await prisma.adminAuditLog.count({ where: { action: 'ch-pilot-markets' } })).toBe(1);
    // Live key, not activated: closed for everybody - no LLC fallback.
    for (const who of ['customer', 'admin']) {
      const checkout = await Q.digitisationCheckout(null, { input: apollonInput('DE') }, ctx(who));
      expect(checkout).toMatchObject({ available: false, seller: null });
      expect(checkout.problems).toContain('Orders from Germany are not open yet.');
    }

    // Admin test orders: Apollon's TEST key.
    process.env.STRIPE_APOLLON_CH_SECRET_KEY = 'sk_test_apollon';
    clearMerchantAccountCache();
    // FR and GB get a configured route for admin trials; it stays off.
    for (const market of ['FR', 'GB']) {
      await RM.updateDigitisationRoute(null, { market, direction: 'INBOUND', input: { ...upsImport, dropOff: { carrierName: 'UPS', url: `https://www.ups.com/dropoff/?country=${market}&postal={postalCode}` } } }, ctx('admin'));
    }
    for (const market of ['DE', 'US']) {
      const checkout = await Q.digitisationCheckout(null, { input: apollonInput(market) }, ctx('customer'));
      expect(checkout).toMatchObject({ available: false, seller: null });
    }
    for (const row of existing) expect((await order(row.number)).merchant).toBe('LLC');

    // Pilot orders across the border are digital-only: no USB stick or CD copy.
    for (const extra of [{ usbStick: true }, { cdCopies: 2 }]) {
      const checkout = await Q.digitisationCheckout(null, { input: { ...apollonInput('DE', 'RETURN'), ...extra } }, ctx('admin'));
      expect(checkout.problems).toContain('USB sticks and CD copies cannot be sent to Germany yet - your files are delivered as downloads. Remove them to continue.');
    }
    // Within Switzerland they stay available.
    const swiss = await Q.digitisationCheckout(null, { input: { ...chInput(), usbStick: true, cdCopies: 1 } }, ctx('admin'));
    expect(swiss.problems.some((problem: string) => problem.includes('USB sticks'))).toBe(false);
  });

  for (const market of ['DE', 'FR', 'GB', 'US']) {
    it(`sells a ${market} test order on the ACS channel: BMMG's terms, ACS's Stripe account, its refunds`, async () => {
      const input = apollonInput(market);
      const { options, ids } = await quote(input, 'admin');
      expect(options.problems).toEqual([]);
      const checkout = await Q.digitisationCheckout(null, { input: { ...input, ...ids } }, ctx('admin'));
      expect(checkout.available).toBe(true);
      expect(checkout.currency).toBe(marketCurrency[market]);
      expect(checkout.seller).toMatchObject({ code: 'APOLLON_CH', legalName: 'Bruneau Music & Media Group LLC', policyKind: 'DIGITISATION_TERMS', mode: 'TEST' });
      expect(checkout.policies.map((doc: any) => doc.kind)).toEqual(expect.arrayContaining(['DIGITISATION_TERMS', 'USAGE_STORAGE_POLICY']));
      expect(checkout.policies.map((doc: any) => doc.kind)).not.toContain('CH_PILOT_TERMS');
      expect(checkout.importCharges).toEqual([expect.objectContaining({ customsCase: 'NO_RETURN', procedure: 'Definitive import, DAP' })]);
      // BMMG's terms are required; the former Swiss pilot terms do not stand in for them.
      await expect(M.createDigitisationOrder(null, { input: { ...input, ...ids, acceptedPolicyIds: [policies.CH_PILOT_TERMS, policies.USAGE_STORAGE_POLICY] } }, ctx('admin'))).rejects.toThrow('Please accept');

      const llcSessions = llc.calls.sessions.length;
      const started = await M.createDigitisationOrder(null, { input: { ...input, ...ids } }, ctx('admin'));
      expect(llc.calls.sessions.length).toBe(llcSessions);
      const params = apollon.calls.sessions[apollon.calls.sessions.length - 1];
      expect(params.metadata).toMatchObject({ merchant: 'APOLLON_CH', orderNumber: started.number, userId: users.admin.id });
      expect(params.line_items[0].price_data.currency).toBe(marketCurrency[market].toLowerCase());
      const row = await order(started.number);
      expect(row).toMatchObject({ merchant: 'APOLLON_CH', merchantAccountRef: APOLLON_ACCOUNT, currency: marketCurrency[market], labCode: 'CH', deliveryMethod: 'DROP_OFF', pickupDate: null });
      expect(row.totalCents).toBe(params.line_items.reduce((sum: number, line: any) => sum + line.price_data.unit_amount * line.quantity, 0));

      // Paid only through Apollon's endpoint; the LLC endpoint records nothing.
      const sessionId = sessionOf(apollon, started.number);
      const onLlc = paidEvent(apollon, sessionId, SECRETS.llc);
      await handleStripeWebhook(prisma, onLlc.body, onLlc.signature);
      expect((await order(started.number)).status).toBe('PENDING_PAYMENT');
      await pay(apollon, started.number, SECRETS.apollon);
      await pay(apollon, started.number, SECRETS.apollon);
      const paid = await order(started.number);
      expect(paid.status).toBe('PAID');
      expect(paid.events.filter((e) => e.type === 'PAID')).toHaveLength(1);

      // Refunded on Apollon's account, never the LLC's.
      const llcRefunds = llc.calls.refunds.length;
      const view = await M.cancelDigitisationOrder(null, { number: started.number }, ctx('admin'));
      expect(view.status).toBe('REFUNDED');
      expect(apollon.calls.refunds.pop()).toMatchObject({ params: { payment_intent: `pi_${sessionId}` } });
      expect(llc.calls.refunds.length).toBe(llcRefunds);
    });
  }

  it('never pays a test order with the live key, opens a market only by explicit activation, and keeps sellers and refunds on rollback', async () => {
    const input = apollonInput('DE');
    const testOrder = await M.createDigitisationOrder(null, { input: { ...input, ...(await quote(input, 'admin')).ids } }, ctx('admin'));
    expect((await order(testOrder.number)).quote).toMatchObject({ sellerMode: 'TEST' });

    process.env.STRIPE_APOLLON_CH_SECRET_KEY = 'sk_live_apollon';
    clearMerchantAccountCache();
    await expect(M.payDigitisationOrder(null, { number: testOrder.number }, ctx('admin'))).rejects.toThrow('placed as a test order and cannot be paid in live mode');
    // Live key, DE not activated: closed, still not the LLC.
    expect((await Q.digitisationCheckout(null, { input }, ctx('admin'))).seller).toBeNull();
    await expect(LM.setDigitisationApollonLive(null, { market: 'DE', live: true, confirm: 'LIVE CH' }, ctx('admin'))).rejects.toThrow('Type "LIVE DE"');
    await LM.setDigitisationApollonLive(null, { market: 'DE', live: true, confirm: 'LIVE DE' }, ctx('admin'));
    // Activated: public live orders, sold by Apollon.
    const live = await Q.digitisationCheckout(null, { input }, ctx('customer'));
    expect(live.seller).toMatchObject({ code: 'APOLLON_CH', mode: 'LIVE' });
    const liveOrder = await M.createDigitisationOrder(null, { input: { ...input, ...(await quote(input)).ids } }, ctx('customer'));
    expect(apollon.sessions.get(sessionOf(apollon, liveOrder.number)).livemode).toBe(true);

    // Activation withdrawn: closed at once; a payment still arriving is refunded on Apollon's account.
    const withdrawn = await LM.setDigitisationApollonLive(null, { market: 'DE', live: false }, ctx('admin'));
    expect(withdrawn.liveMarkets).toEqual(['CH']);
    expect((await Q.digitisationCheckout(null, { input }, ctx('customer'))).seller).toBeNull();
    const llcRefunds = llc.calls.refunds.length;
    await pay(apollon, liveOrder.number, SECRETS.apollon);
    expect((await order(liveOrder.number)).status).toBe('REFUNDED');
    expect(apollon.calls.refunds.pop()).toMatchObject({ params: { payment_intent: `pi_${sessionOf(apollon, liveOrder.number)}` } });
    expect(llc.calls.refunds.length).toBe(llcRefunds);

    // Removing the markets is the explicit way back to the LLC for new orders; orders keep their seller.
    await LM.setDigitisationApollonLive(null, { market: 'DE', live: true, confirm: 'LIVE DE' }, ctx('admin'));
    const status = await LM.setDigitisationApollonMarkets(null, { markets: [] }, ctx('admin'));
    expect(status).toMatchObject({ markets: ['CH'], liveMarkets: ['CH'] });
    expect((await Q.digitisationCheckout(null, { input: { ...input, acceptedPolicyIds: [] } }, ctx('customer'))).seller.code).toBe('LLC');
    expect((await order(testOrder.number)).merchant).toBe('APOLLON_CH');
    expect((await order(liveOrder.number)).merchant).toBe('APOLLON_CH');
  });

  it('refunds an Apollon test payment with its test credentials after the live key is installed, late payments included', async () => {
    process.env.STRIPE_APOLLON_CH_SECRET_KEY = 'sk_test_apollon';
    clearMerchantAccountCache();
    await LM.setDigitisationApollonMarkets(null, { markets: ['DE'] }, ctx('admin'));
    const input = apollonInput('DE');
    const paidTest = await place(input, 'admin');
    await pay(apollon, paidTest.number, SECRETS.apollon);
    expect((await order(paidTest.number)).status).toBe('PAID');
    // Cancelled before paying; its payment tab is completed later.
    const lateTest = await place(input, 'admin');
    await M.cancelDigitisationOrder(null, { number: lateTest.number }, ctx('admin'));

    // Live credentials installed. Without Apollon's test key kept besides
    // them, the refund is refused - never attempted with the live key.
    Object.assign(process.env, { STRIPE_APOLLON_CH_SECRET_KEY: 'sk_live_apollon', STRIPE_APOLLON_CH_WEBHOOK_SECRET: 'whsec_apollon_live' });
    clearMerchantAccountCache();
    const refundsBefore = apollon.calls.refunds.length;
    await expect(M.cancelDigitisationOrder(null, { number: paidTest.number }, ctx('admin'))).rejects.toThrow("Apollon Care AG's test Stripe key is not configured");
    expect((await order(paidTest.number)).status).toBe('PAID');
    expect(apollon.calls.refunds.length).toBe(refundsBefore);
    // The LLC's test key is never used for Apollon's orders.
    process.env.STRIPE_APOLLON_CH_TEST_SECRET_KEY = 'sk_test_llc_shared';
    await expect(M.cancelDigitisationOrder(null, { number: paidTest.number }, ctx('admin'))).rejects.toThrow("Apollon Care AG's test Stripe key is not configured");

    Object.assign(process.env, { STRIPE_APOLLON_CH_TEST_SECRET_KEY: 'sk_test_apollon', STRIPE_APOLLON_CH_TEST_WEBHOOK_SECRET: SECRETS.apollon });
    const llcRefunds = llc.calls.refunds.length;
    expect((await M.cancelDigitisationOrder(null, { number: paidTest.number }, ctx('admin'))).status).toBe('REFUNDED');
    expect(apollon.calls.refunds.pop()).toMatchObject({ key: 'sk_test_apollon', params: { payment_intent: `pi_${sessionOf(apollon, paidTest.number)}` } });
    // The late test payment, signed with the test endpoint's secret: verified against the order's mode and refunded in test mode.
    await pay(apollon, lateTest.number, SECRETS.apollon);
    expect((await order(lateTest.number)).status).toBe('REFUNDED');
    expect(apollon.calls.refunds.pop()).toMatchObject({ key: 'sk_test_apollon', params: { payment_intent: `pi_${sessionOf(apollon, lateTest.number)}` }, options: { idempotencyKey: expect.stringContaining('late-refund') } });
    expect(llc.calls.refunds.length).toBe(llcRefunds);
    // Both stay Apollon's orders.
    for (const number of [paidTest.number, lateTest.number]) expect((await order(number)).merchant).toBe('APOLLON_CH');

    Object.assign(process.env, { STRIPE_APOLLON_CH_WEBHOOK_SECRET: SECRETS.apollon });
    delete process.env.STRIPE_APOLLON_CH_TEST_SECRET_KEY;
    delete process.env.STRIPE_APOLLON_CH_TEST_WEBHOOK_SECRET;
    await LM.setDigitisationApollonMarkets(null, { markets: [] }, ctx('admin'));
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
