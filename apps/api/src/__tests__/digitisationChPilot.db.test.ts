import { PassThrough } from 'node:stream';
import Stripe from 'stripe';

// Swiss pilot end to end against a real PostgreSQL with every migration
// applied (docs/plans/digitisation-service.md, "Swiss pilot"). Stripe, Swiss
// Post and the object store are replaced by fakes; webhook payloads carry
// real Stripe signatures. Runs only with TEST_DATABASE_URL set, e.g.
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
jest.mock('../lib/libraryMediaStore', () => {
  const actual = jest.requireActual('../lib/libraryMediaStore');
  return { ...actual, libraryMediaStoreConfigured: () => true, deleteStoredUpload: async () => undefined };
});

import { PrismaClient } from '@my-music-coach/database';
import { digitisationOrderResolvers, handleDigitisationMerchantWebhook, stripeProvider } from '../resolvers/digitisationOrders';
import { digitisationLabResolvers } from '../resolvers/digitisationLab';
import { supportResolvers } from '../resolvers/support';
import { handleStripeWebhook } from '../resolvers/payments';
import { merchantStripeProvider, CH_PILOT_SETTING, clearMerchantAccountCache } from '../lib/digitisationMerchants';
import { swissPostProvider, labelStore, attachSwissPostLabel, applySwissPostScan } from '../lib/swissPostPilot';
import { runShippingBookings, quoteHash, easypostProvider } from '../lib/digitisationShippingService';
import { orderZipEntries, zipObjectSource, streamOrderZip } from '../lib/digitisationZip';
import { canViewItem, itemMediaUrl, mediaRequestAllowed, visibleItemWhere } from '../lib/libraryVisibility';
import { verifyLinkToken } from '../lib/signedLinks';
import { currentPriceList } from '../resolvers/digitisation';
import { computeQuote } from '../lib/digitisationPricing';
import { pickupDates, validateAddress } from '../lib/digitisationOrders';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;

const APOLLON_ACCOUNT = 'acct_apollon_test';
const SECRETS = { llc: 'whsec_llc_test', apollon: 'whsec_apollon_test' };
const signer = new Stripe('sk_test_signer');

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

suite('Swiss pilot (database)', () => {
  let prisma: PrismaClient;
  let llc: Fake;
  let apollon: Fake;
  const users: Record<string, { id: string; role: string; email: string }> = {};
  const policies: Record<string, string> = {};
  const Q = digitisationOrderResolvers.Query as any;
  const M = digitisationOrderResolvers.Mutation as any;
  const LQ = digitisationLabResolvers.Query as any;
  const LM = digitisationLabResolvers.Mutation as any;
  const ctx = (who: string) => ({ prisma, user: users[who] } as any);

  const chAddress = { name: 'Heidi Muster', street1: 'Bahnhofstrasse 1', postalCode: '8001', city: 'Zürich', country: 'CH', phone: '+41 44 123 45 67' };
  const usAddress = { name: 'Ada Lovelace', street1: '1 Main St', postalCode: '10001', city: 'New York', region: 'NY', country: 'US', phone: '+1 212 555 0100' };
  const chInput = (originals = 'RETURN') => ({
    country: 'CH',
    lines: [{ sku: 'CASSETTE', quantity: 2 }],
    originals,
    pickupAddress: chAddress,
    declaredValueCents: 0,
    insured: false,
    acceptedPolicyIds: [policies.CH_PILOT_TERMS, policies.USAGE_STORAGE_POLICY],
  });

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

  const order = (number: string) => prisma.digitisationOrder.findUniqueOrThrow({ where: { number }, include: { events: true, shipments: true } });
  const sessionOf = (fake: Fake, number: string) => [...fake.sessions.values()].filter((s) => s.metadata.orderNumber === number).pop().id as string;

  beforeAll(async () => {
    Object.assign(process.env, {
      JWT_SECRET: 'jwt-test',
      FRONTEND_URL: 'https://mymusic.test',
      STRIPE_SECRET_KEY: 'sk_test_llc_shared',
      STRIPE_WEBHOOK_SECRET: SECRETS.llc,
      STRIPE_APOLLON_CH_SECRET_KEY: 'sk_test_apollon',
      STRIPE_APOLLON_CH_WEBHOOK_SECRET: SECRETS.apollon,
      STRIPE_APOLLON_CH_ACCOUNT_ID: APOLLON_ACCOUNT,
    });
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    llc = fakeStripe('llc', 'acct_llc');
    apollon = fakeStripe('apollon', APOLLON_ACCOUNT);
    stripeProvider.get = () => llc as any;
    merchantStripeProvider.get = (code: string) => (code === 'LLC' ? (llc as any) : (apollon as any));
    easypostProvider.client = () => {
      throw new Error('EasyPost is not used in this test');
    };
    labelStore.put = async () => SHA;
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
    await prisma.digitisationLab.update({ where: { code: 'CH' }, data: { ...lab, routingCountries: ['FR', 'DE', 'GB', 'CH'] } });
    await prisma.digitisationLab.update({ where: { code: 'US' }, data: { ...lab, legalName: 'US lab', street1: '5 Lab Ave', postalCode: '10002', city: 'New York', region: 'NY', phone: '+1 212 555 0199' } });
    await prisma.adminSetting.create({ data: { key: 'digitisation.enabled', value: 'true' } });
    await prisma.libraryMediaObject.create({ data: { sha256: SHA, contentType: 'audio/flac', size: 17 } });
  });

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await prisma?.$disconnect();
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
    expect(status).toMatchObject({ enabled: true, accountVerified: true, stripeMode: 'TEST', webhookConfigured: true, pickupEnabled: false, swissPostApiConnected: false });
    expect(await prisma.adminAuditLog.count({ where: { target: CH_PILOT_SETTING } })).toBe(1);
  });

  // ── Checkout and payment ──────────────────────────────────────────────────
  let first = '';
  it('sells a Swiss order as Apollon Care AG through its own Stripe account', async () => {
    const checkout = await Q.digitisationCheckout(null, { input: chInput() }, ctx('customer'));
    expect(checkout.available).toBe(true);
    expect(checkout.seller).toMatchObject({ code: 'APOLLON_CH', legalName: 'Apollon Care AG', storefront: 'mymusic.coach', policyKind: 'CH_PILOT_TERMS', policyVersion: 2, deliveryMethod: 'SWISS_POST_DROPOFF' });
    expect(checkout.policies.map((doc: any) => doc.kind).sort()).toEqual(['CH_PILOT_TERMS', 'USAGE_STORAGE_POLICY']);
    expect(checkout.pickupDates).toEqual([]);
    expect(checkout.extraLines.map((line: any) => line.sku)).toEqual(['SHIPPING_PICKUP', 'SHIPPING_RETURN']);

    // The LLC's terms alone are not enough for a Swiss order.
    await expect(M.createDigitisationOrder(null, { input: { ...chInput(), acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] } }, ctx('customer'))).rejects.toThrow('Please accept');

    const started = await M.createDigitisationOrder(null, { input: chInput() }, ctx('customer'));
    first = started.number;
    expect(started.checkoutUrl).toContain('apollon');
    expect(llc.calls.sessions).toHaveLength(0);
    const params = apollon.calls.sessions[0];
    expect(params.metadata).toMatchObject({ type: 'digitisation', merchant: 'APOLLON_CH', orderNumber: first, userId: users.customer.id });
    expect(params.line_items[0].price_data.currency).toBe('chf');
    expect(params.expires_at).toBeGreaterThan(Date.now() / 1000 + 29 * 60);

    const row = await order(first);
    expect(row).toMatchObject({ merchant: 'APOLLON_CH', merchantAccountRef: APOLLON_ACCOUNT, deliveryMethod: 'SWISS_POST_DROPOFF', currency: 'CHF', status: 'PENDING_PAYMENT' });
    const view = await Q.digitisationOrder(null, { number: first }, ctx('customer'));
    expect(view.seller).toMatchObject({ legalName: 'Apollon Care AG', policyVersion: 2, policyId: policies.CH_PILOT_TERMS });
  });

  it('refuses to change the merchant of an order', async () => {
    const row = await order(first);
    await expect(prisma.digitisationOrder.update({ where: { id: row.id }, data: { merchant: 'LLC' } })).rejects.toThrow();
    await expect(prisma.digitisationOrder.update({ where: { id: row.id }, data: { merchantAccountRef: 'acct_other' } })).rejects.toThrow();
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

  it('marks the order paid once, however often Stripe replays the event', async () => {
    const sessionId = sessionOf(apollon, first);
    const event = paidEvent(apollon, sessionId, SECRETS.apollon);
    expect(await handleDigitisationMerchantWebhook(prisma, event.body, event.signature)).toBe('ok');
    expect(await handleDigitisationMerchantWebhook(prisma, event.body, event.signature)).toBe('ok');
    // The success page confirms the same payment again.
    await M.reconcileDigitisationPayment(null, { sessionId }, ctx('customer'));
    const row = await order(first);
    expect(row.status).toBe('PAID');
    expect(row.events.filter((e) => e.type === 'PAID')).toHaveLength(1);
    expect(await prisma.payment.count({ where: { providerRef: sessionId } })).toBe(1);
    expect(await prisma.mailOutboxMessage.count({ where: { subject: { contains: first } } })).toBe(1);
    const mail = await prisma.mailOutboxMessage.findFirstOrThrow({ where: { subject: { contains: first } } });
    expect(mail.html).toContain('Apollon Care AG');
    // No Swiss Post API: the label waits for the lab; nothing booked.
    expect(row.shipments).toHaveLength(0);
  });

  it('never gives a Swiss order to the courier booking job', async () => {
    const result = await runShippingBookings(prisma);
    expect(result).toEqual({ booked: 0, failed: 0, onHold: 0 });
    expect((await order(first)).shippingAttempts).toBe(0);
    await expect(M.retryDigitisationShipping(null, { number: first }, ctx('admin'))).rejects.toThrow('Swiss Post');
  });

  it('puts a payment of the wrong amount on hold', async () => {
    const started = await M.createDigitisationOrder(null, { input: chInput() }, ctx('customer'));
    const event = paidEvent(apollon, sessionOf(apollon, started.number), SECRETS.apollon, { amount: 100 });
    await handleDigitisationMerchantWebhook(prisma, event.body, event.signature);
    const row = await order(started.number);
    expect(row.status).toBe('ON_HOLD');
    expect(row.events.some((e) => e.type === 'ON_HOLD' && !e.customerVisible)).toBe(true);
  });

  // ── Labels and tracking ───────────────────────────────────────────────────
  it('attaches the prepaid Swiss Post label (no pickup booking) and follows the parcel', async () => {
    await expect(LM.attachDigitisationLabel(null, { number: first, input: { direction: 'INBOUND', trackingCode: '1Z999' } }, ctx('admin'))).rejects.toThrow('Swiss Post tracking number');
    await expect(LM.attachDigitisationLabel(null, { number: first, input: { direction: 'INBOUND', trackingCode: '99.00.123456.12345678' } }, ctx('customer'))).rejects.toThrow();
    const row = await order(first);
    await attachSwissPostLabel(prisma, { ...row, lines: [] }, { direction: 'INBOUND', trackingCode: '99.00.123456.12345678', labelPdf: Buffer.from('%PDF-1.4 label'), actorId: users.admin.id });
    await expect(LM.attachDigitisationLabel(null, { number: first, input: { direction: 'INBOUND', trackingCode: '990012345612345679' } }, ctx('admin'))).rejects.toThrow();

    const view = await Q.digitisationOrder(null, { number: first }, ctx('customer'));
    expect(view.status).toBe('LABEL_READY');
    const label = view.shipments[0];
    expect(label).toMatchObject({ direction: 'INBOUND', carrier: 'SwissPost', trackingCode: '990012345612345678', trackingUrl: 'https://service.post.ch/ekp-web/ui/entry/search/990012345612345678' });
    expect(label.labelUrl).toMatch(/^\/api\/digitisation\/shipments\/.+\/label\?t=/);
    expect(verifyLinkToken('shipment-label', label.id, new URL(label.labelUrl, 'https://x').searchParams.get('t'))).toBe(true);
    expect(await prisma.mailOutboxMessage.count({ where: { subject: { contains: 'Swiss Post label' } } })).toBe(1);

    await LM.recordDigitisationShipmentScan(null, { shipmentId: label.id, status: 'IN_TRANSIT', message: 'Handed in at Zürich 1' }, ctx('admin'));
    expect((await order(first)).status).toBe('IN_TRANSIT');
    await LM.recordDigitisationShipmentScan(null, { shipmentId: label.id, status: 'DELIVERED', message: 'Delivered to the lab' }, ctx('admin'));
    const delivered = await order(first);
    expect(delivered.status).toBe('RECEIVED');
    expect(delivered.events.map((e) => e.type)).not.toContain('PICKUP_BOOKED');
    expect(await applySwissPostScan(prisma, label.id, (delivered.shipments[0].events as any[]).slice(-1)[0])).toBe('duplicate');
  });

  it('creates the label through a (mocked) Swiss Post API when one is connected', async () => {
    const original = { ...swissPostProvider };
    swissPostProvider.configured = () => true;
    swissPostProvider.createLabel = async () => ({ trackingCode: 'RR123456789CH', labelPdf: Buffer.from('%PDF-1.7 api label'), service: 'PostPac Priority' });
    try {
      const started = await M.createDigitisationOrder(null, { input: chInput('DONATE') }, ctx('customer'));
      const event = paidEvent(apollon, sessionOf(apollon, started.number), SECRETS.apollon);
      await handleDigitisationMerchantWebhook(prisma, event.body, event.signature);
      const row = await order(started.number);
      expect(row.status).toBe('LABEL_READY');
      expect(row.shipments.map((s) => [s.direction, s.trackingCode, s.provider])).toEqual([['INBOUND', 'RR123456789CH', 'SWISS_POST']]);
    } finally {
      Object.assign(swissPostProvider, original);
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
    // Private playback: owner yes, second account and anonymous no.
    expect(canViewItem(users.customer, item)).toBe(true);
    expect(canViewItem(users.other, item)).toBe(false);
    expect(canViewItem(null, item)).toBe(false);
    expect(await prisma.libraryItem.count({ where: { id: item.id, ...visibleItemWhere(users.other) } as any })).toBe(0);
    expect(await prisma.libraryItem.count({ where: { id: item.id, ...visibleItemWhere(users.customer) } as any })).toBe(1);
    const signed = itemMediaUrl(item, `/api/library/items/${item.id}/files/0`);
    expect(mediaRequestAllowed(item, new URL(signed, 'https://x').searchParams.get('t'))).toBe(true);
    expect(mediaRequestAllowed(item, undefined)).toBe(false);

    // ZIP: the owner's signed link works; the second account cannot get one.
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
    // A link signed for another order does not open this one.
    const other = await prisma.digitisationOrder.findFirstOrThrow({ where: { number: { not: first } } });
    const otherToken = (await import('../lib/signedLinks')).linkToken('order-zip', other.id);
    expect(await orderZipEntries(prisma, first, otherToken)).toBeNull();
  });

  it('sends the originals back with a tracked Swiss Post parcel when chosen', async () => {
    const view = await LM.attachDigitisationLabel(null, { number: first, input: { direction: 'RETURN', trackingCode: '99.00.654321.87654321', service: 'PostPac Priority Signature' } }, ctx('admin'));
    expect(view.status).toBe('RETURN_SHIPPED');
    const ret = view.shipments.find((s: any) => s.direction === 'RETURN');
    // The customer does not get the return label itself.
    expect((await Q.digitisationOrder(null, { number: first }, ctx('customer'))).shipments.find((s: any) => s.direction === 'RETURN').labelUrl).toBeNull();
    await LM.recordDigitisationShipmentScan(null, { shipmentId: ret.id, status: 'DELIVERED', message: 'Delivered' }, ctx('admin'));
    expect((await order(first)).status).toBe('COMPLETED');
  });

  it('creates no return shipment for donated or disposed originals', async () => {
    const started = await M.createDigitisationOrder(null, { input: chInput('DISPOSE') }, ctx('customer'));
    const number = started.number;
    expect((await order(number)).quote).toMatchObject({ shipping: { return: null } });
    await handleDigitisationMerchantWebhook(prisma, ...(Object.values(paidEvent(apollon, sessionOf(apollon, number), SECRETS.apollon)) as [Buffer, string]));
    await LM.attachDigitisationLabel(null, { number, input: { direction: 'INBOUND', trackingCode: '990011111111111111' } }, ctx('admin'));
    await LM.receiveDigitisationParcel(null, { number, itemCount: 1 }, ctx('admin'));
    await LM.advanceDigitisationOrder(null, { number, status: 'IN_PROGRESS' }, ctx('admin'));
    await LM.addDigitisationRecording(null, { number, input: { title: 'Tape', tracks: [{ fileUrl: 'local://upload/c' }] } }, ctx('admin'));
    await LM.advanceDigitisationOrder(null, { number, status: 'FILES_READY' }, ctx('admin'));
    await expect(LM.attachDigitisationLabel(null, { number, input: { direction: 'RETURN', trackingCode: '990022222222222222' } }, ctx('admin'))).rejects.toThrow('no return shipment');
    const done = await LM.completeDigitisationOrder(null, { number }, ctx('admin'));
    expect(done.status).toBe('COMPLETED');
    expect(done.shipments.map((s: any) => s.direction)).toEqual(['INBOUND']);
    expect(done.events.some((e: any) => e.type === 'ORIGINALS_DISPOSED')).toBe(true);
  });

  // ── Cancellation and refunds go back to the Swiss account ─────────────────
  it('refunds a cancelled Swiss order on the Swiss account', async () => {
    const started = await M.createDigitisationOrder(null, { input: chInput() }, ctx('customer'));
    const sessionId = sessionOf(apollon, started.number);
    await handleDigitisationMerchantWebhook(prisma, ...(Object.values(paidEvent(apollon, sessionId, SECRETS.apollon)) as [Buffer, string]));
    const llcRefunds = llc.calls.refunds.length;
    const view = await M.cancelDigitisationOrder(null, { number: started.number, reason: 'Changed my mind' }, ctx('customer'));
    expect(view.status).toBe('REFUNDED');
    expect(apollon.calls.refunds.pop()).toMatchObject({ params: { payment_intent: `pi_${sessionId}` }, options: { idempotencyKey: expect.stringContaining('digitisation-refund-') } });
    expect(llc.calls.refunds).toHaveLength(llcRefunds);
    // An unpaid one is cancelled and its Swiss session expired.
    const unpaid = await M.createDigitisationOrder(null, { input: chInput() }, ctx('customer'));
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

  // ── Rollback switch ───────────────────────────────────────────────────────
  it('takes no payment once the launch switch is off, and refunds a late one', async () => {
    const open = await M.createDigitisationOrder(null, { input: chInput() }, ctx('customer'));
    const status = await LM.setDigitisationChPilot(null, { enabled: false }, ctx('admin'));
    expect(status.enabled).toBe(false);
    const sessionsBefore = apollon.calls.sessions.length;
    await expect(M.payDigitisationOrder(null, { number: open.number }, ctx('customer'))).rejects.toThrow('paused');
    await expect(M.createDigitisationOrder(null, { input: chInput() }, ctx('customer'))).rejects.toThrow('Switzerland');
    expect(apollon.calls.sessions.length).toBe(sessionsBefore);
    // A session opened before the switch is paid anyway: refunded in full.
    const sessionId = sessionOf(apollon, open.number);
    await handleDigitisationMerchantWebhook(prisma, ...(Object.values(paidEvent(apollon, sessionId, SECRETS.apollon)) as [Buffer, string]));
    const row = await order(open.number);
    expect(row.status).toBe('REFUNDED');
    expect(row.paidAt).toBeNull();
    expect(apollon.calls.refunds.pop()).toMatchObject({ params: { payment_intent: `pi_${sessionId}` } });
    // Existing Swiss orders keep their seller and can still be refunded.
    expect((await order(first)).merchant).toBe('APOLLON_CH');
  });

  // ── The LLC is unchanged ──────────────────────────────────────────────────
  it('still sells, confirms and refunds US orders as the LLC on the shared account', async () => {
    const input = { country: 'US', lines: [{ sku: 'VINYL_LP', quantity: 1 }], originals: 'DONATE', pickupAddress: usAddress, declaredValueCents: 0, insured: false, acceptedPolicyIds: [policies.DIGITISATION_TERMS, policies.USAGE_STORAGE_POLICY] };
    const lab = await prisma.digitisationLab.findUniqueOrThrow({ where: { code: 'US' } });
    const list = await currentPriceList(prisma as any);
    const quote = computeQuote(input as any, list.table, list.rules);
    const media = quote.lines.map((line) => ({ sku: line.sku, quantity: line.quantity }));
    const hash = quoteHash({ lab: lab as any, media, pickupAddress: validateAddress(usAddress, 'Pickup address'), returnAddress: null, originals: 'DONATE', currency: 'USD' });
    const rate = await prisma.digitisationRateQuote.create({
      data: { userId: users.customer.id, leg: 'INBOUND', mode: 'TEST', labCode: 'US', easypostShipmentId: 'shp_test', easypostRateId: 'rate_test', carrier: 'USPS', service: 'GroundAdvantage', rawCents: 1000, rawCurrency: 'USD', amountCents: 1050, currency: 'USD', addressHash: hash, expiresAt: new Date(Date.now() + 3600_000) },
    });
    const checkout = await Q.digitisationCheckout(null, { input: { ...input, inboundRateId: rate.id } }, ctx('customer'));
    expect(checkout.seller).toMatchObject({ code: 'LLC', legalName: 'Bruneau Music & Media Group LLC', policyKind: 'DIGITISATION_TERMS', deliveryMethod: 'COURIER_PICKUP' });
    expect(checkout.policies.map((doc: any) => doc.kind)).not.toContain('CH_PILOT_TERMS');

    const apollonSessions = apollon.calls.sessions.length;
    const started = await M.createDigitisationOrder(null, { input: { ...input, inboundRateId: rate.id, pickupDate: pickupDates(lab)[0] } }, ctx('customer'));
    expect(apollon.calls.sessions.length).toBe(apollonSessions);
    expect(llc.calls.sessions.pop().metadata).toMatchObject({ merchant: 'LLC', orderNumber: started.number });
    const row = await order(started.number);
    expect(row).toMatchObject({ merchant: 'LLC', merchantAccountRef: null, deliveryMethod: 'COURIER_PICKUP' });

    // The LLC order through the Swiss endpoint is refused.
    const sessionId = sessionOf(llc, started.number);
    const wrong = paidEvent(llc, sessionId, SECRETS.apollon);
    expect(await handleDigitisationMerchantWebhook(prisma, wrong.body, wrong.signature)).toBe('rejected');
    // Through its own endpoint (shared secret) it is paid as before.
    const right = paidEvent(llc, sessionId, SECRETS.llc);
    await handleStripeWebhook(prisma, right.body, right.signature);
    await handleStripeWebhook(prisma, right.body, right.signature);
    const paid = await order(started.number);
    expect(paid.status).toBe('PAID');
    expect(paid.events.filter((e) => e.type === 'PAID')).toHaveLength(1);
    await expect(LM.attachDigitisationLabel(null, { number: started.number, input: { direction: 'INBOUND', trackingCode: '990033333333333333' } }, ctx('admin'))).rejects.toThrow('courier flow');

    await new Promise((resolve) => setTimeout(resolve, 200));
    const apollonRefunds = apollon.calls.refunds.length;
    const view = await M.cancelDigitisationOrder(null, { number: started.number }, ctx('customer'));
    expect(view.status).toBe('REFUNDED');
    expect(llc.calls.refunds.pop()).toMatchObject({ params: { payment_intent: `pi_${sessionId}` } });
    expect(apollon.calls.refunds.length).toBe(apollonRefunds);
  });
});
