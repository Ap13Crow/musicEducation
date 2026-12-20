import { randomUUID } from 'node:crypto';
import { GraphQLError } from 'graphql';
import { requireRole } from '../middleware/auth.js';
import type { GraphQLContext } from '../types.js';
import { auditAdminChange } from '../lib/adminAudit.js';
import {
  CH_PILOT_SETTING,
  CH_PILOT_MARKETS_SETTING,
  CH_PILOT_LIVE_SETTING,
  CH_PILOT_LIVE_CREDENTIALS_SETTING,
  PILOT_COUNTRY,
  PILOT_MARKETS,
  apollonLiveMarkets,
  apollonActiveLiveMarkets,
  apollonSharesAccount,
  apollonPilotMarkets,
  chPilotEnabled,
  currentLiveFingerprint,
  liveActivationFingerprints,
  keyIsLive,
  merchantAccountId,
  merchantSecretKey,
  merchantWebhookSecret,
  verifyMerchantAccount,
} from '../lib/digitisationMerchants.js';
import { queueCustomerMail } from '../lib/digitisationShippingService.js';
import { routeBlockers } from '../lib/digitisationRoutes.js';
import { ingestUploadedTracks } from '../lib/libraryRecordings.js';
import { deleteStoredUpload, libraryMediaStoreConfigured } from '../lib/libraryMediaStore.js';
import { libraryShareUrl } from '../lib/libraryLinks.js';
import { loadOrder, presentOrder } from './digitisationOrders.js';
import { logger } from '../utils/logger.js';

// The lab side of a digitisation order (admin only), plus the Swiss pilot's
// launch switch (docs/plans/digitisation-service.md):
//   receive the parcel -> start -> attach the transfers (private Library
//   items owned by the customer) -> quality check -> files ready ->
//   return label (RETURN) or donation/disposal (DONATE / DISPOSE).
// Every step writes an OrderEvent; customer-visible ones also e-mail.

type Prisma = GraphQLContext['prisma'];

const badInput = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};

// The lab's working steps after the parcel has arrived.
const LAB_STEPS: Record<string, string[]> = {
  IN_PROGRESS: ['RECEIVED'],
  QUALITY_CHECK: ['IN_PROGRESS'],
  FILES_READY: ['IN_PROGRESS', 'QUALITY_CHECK'],
};
const STEP_MESSAGES: Record<string, string> = {
  IN_PROGRESS: 'We have started digitising your recordings.',
  QUALITY_CHECK: 'Your transfers are done and in our quality check.',
  FILES_READY: 'Your recordings are ready: listen to them in your Library (My recordings) or download them as a ZIP from this page.',
};
// Statuses in which the parcel can be checked in.
const RECEIVABLE = ['PICKUP_BOOKED', 'LABEL_READY', 'AWAITING_PARCEL', 'IN_TRANSIT', 'RECEIVED'];

async function reload(prisma: Prisma, number: string, user: { id: string; role: string }) {
  return presentOrder(await loadOrder(prisma, number, user), user);
}

async function pilotStatus(prisma: Prisma) {
  const key = merchantSecretKey('APOLLON_CH');
  const problems: string[] = [];
  const shared = apollonSharesAccount();
  if (!key) problems.push(shared ? 'STRIPE_SECRET_KEY (the shared account) is not set.' : 'STRIPE_APOLLON_CH_SECRET_KEY is not set (or equals the shared STRIPE_SECRET_KEY).');
  if (!merchantAccountId('APOLLON_CH')) problems.push('STRIPE_APOLLON_CH_ACCOUNT_ID is not set.');
  if (!merchantWebhookSecret('APOLLON_CH')) problems.push(shared ? 'STRIPE_WEBHOOK_SECRET is not set - payments would only be confirmed on the success page.' : 'STRIPE_APOLLON_CH_WEBHOOK_SECRET is not set - payments would only be confirmed on the success page.');
  let accountVerified = false;
  if (key && merchantAccountId('APOLLON_CH')) {
    try {
      await verifyMerchantAccount('APOLLON_CH');
      accountVerified = true;
    } catch (error: any) {
      problems.push(error?.message ?? 'The Stripe account could not be verified.');
    }
  }
  const lab = await prisma.digitisationLab.findUnique({ where: { code: 'CH' } });
  if (!lab?.enabled) problems.push('The CH lab is closed (Admin > Digitisation > Labs).');
  // Swiss shipping: the CH -> CH routes must be live-checked and on
  // (Admin > Digitisation > Shipping routes); checkout refuses otherwise.
  const routes = await prisma.digitisationRoute.findMany({ where: { market: 'CH' } });
  const inbound = routes.find((route: any) => route.direction === 'INBOUND');
  const routeProblems = inbound ? routeBlockers(inbound as any, lab as any) : ['No CH inbound route exists.'];
  if (!inbound?.enabled) problems.push(`The CH -> CH shipping route is off${routeProblems.length ? `: ${routeProblems.join(' ')}` : '.'}`);
  // Activated markets whose credentials changed since: closed until activated again.
  const activated = await apollonLiveMarkets(prisma);
  const effective = await apollonActiveLiveMarkets(prisma);
  const stale = activated.filter((market) => !effective.includes(market));
  if (stale.length) problems.push(`Live orders are closed in ${stale.join(', ')}: the live credentials changed since activation - check them and activate again.`);
  return {
    enabled: await chPilotEnabled(prisma),
    stripeConfigured: Boolean(key && merchantAccountId('APOLLON_CH')),
    stripeMode: key ? (keyIsLive(key) ? 'LIVE' : 'TEST') : null,
    accountVerified,
    webhookConfigured: Boolean(merchantWebhookSecret('APOLLON_CH')),
    shippingRouteEnabled: Boolean(inbound?.enabled),
    returnRouteEnabled: Boolean(routes.find((route: any) => route.direction === 'RETURN')?.enabled),
    // There is no courier pickup any more.
    pickupEnabled: false,
    // Markets sold by Apollon, and those explicitly activated for live
    // (public) orders. All others take admin test orders only.
    markets: await apollonPilotMarkets(prisma),
    liveMarkets: effective,
    problems,
  };
}

async function saveLiveMarkets(prisma: any, userId: string, before: string[], after: string[], fingerprint?: { market: string; value: string }) {
  const value = JSON.stringify(after);
  await prisma.adminSetting.upsert({ where: { key: CH_PILOT_LIVE_SETTING }, create: { key: CH_PILOT_LIVE_SETTING, value }, update: { value } });
  // The credentials each activation was made with (a hash, never a key).
  const recorded = await liveActivationFingerprints(prisma);
  const prints = Object.fromEntries(Object.entries(recorded).filter(([market]) => after.includes(market)));
  if (fingerprint) prints[fingerprint.market] = fingerprint.value;
  const printValue = JSON.stringify(prints);
  await prisma.adminSetting.upsert({ where: { key: CH_PILOT_LIVE_CREDENTIALS_SETTING }, create: { key: CH_PILOT_LIVE_CREDENTIALS_SETTING, value: printValue }, update: { value: printValue } });
  if (JSON.stringify(before) !== value) {
    await auditAdminChange(prisma, userId, { area: 'digitisation.settings', action: 'ch-pilot-live-markets', target: CH_PILOT_LIVE_SETTING, before: JSON.stringify(before), after: value });
  }
}

export const digitisationLabResolvers = {
  Query: {
    async digitisationChPilotStatus(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return pilotStatus(prisma);
    },
  },

  Mutation: {
    // The Swiss pilot's launch (and rollback) switch. Turning it on checks
    // the configuration first; turning it off always works.
    async setDigitisationChPilot(_: unknown, { enabled }: { enabled: boolean }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      if (enabled) {
        const status = await pilotStatus(prisma);
        if (!status.accountVerified) badInput(`The Swiss pilot cannot open yet: ${status.problems.join(' ')}`);
      }
      const before = await prisma.adminSetting.findUnique({ where: { key: CH_PILOT_SETTING } });
      const value = enabled ? 'true' : 'false';
      await prisma.adminSetting.upsert({ where: { key: CH_PILOT_SETTING }, create: { key: CH_PILOT_SETTING, value }, update: { value } });
      if (before?.value !== value) {
        await auditAdminChange(prisma, user!.id, { area: 'digitisation.settings', action: enabled ? 'ch-pilot-on' : 'ch-pilot-off', target: CH_PILOT_SETTING, before: before?.value ?? null, after: value });
      }
      return pilotStatus(prisma);
    },

    // The pilot origins besides Switzerland that Apollon sells (DE, FR, GB,
    // US). A listed market is Apollon's whatever key is installed: until it
    // is activated for live orders, it takes admin test orders only and is
    // closed to the public - it never falls back to the LLC. Removing a
    // market (which also withdraws its live activation) returns new orders
    // to the LLC; existing orders keep their seller.
    async setDigitisationApollonMarkets(_: unknown, { markets }: { markets: string[] }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const list = [...new Set((markets ?? []).map((code) => String(code).toUpperCase()))].filter((code) => code !== PILOT_COUNTRY);
      const unknown = list.filter((code) => !PILOT_MARKETS.includes(code as any));
      if (unknown.length) badInput(`Not a pilot origin: ${unknown.join(', ')}.`);
      const before = await prisma.adminSetting.findUnique({ where: { key: CH_PILOT_MARKETS_SETTING } });
      const value = JSON.stringify(list.sort());
      await prisma.adminSetting.upsert({ where: { key: CH_PILOT_MARKETS_SETTING }, create: { key: CH_PILOT_MARKETS_SETTING, value }, update: { value } });
      const live = await apollonLiveMarkets(prisma);
      const keptLive = live.filter((code) => code === PILOT_COUNTRY || list.includes(code));
      if (keptLive.length !== live.length) await saveLiveMarkets(prisma, user!.id, live, keptLive);
      if ((before?.value ?? '[]') !== value) {
        await auditAdminChange(prisma, user!.id, { area: 'digitisation.settings', action: 'ch-pilot-markets', target: CH_PILOT_MARKETS_SETTING, before: before?.value ?? null, after: value });
      }
      return pilotStatus(prisma);
    },

    // Explicit activation of live (public) Apollon orders in one market -
    // the only way live orders open. Needs the pilot on, the market in the
    // pilot, Apollon's LIVE key verified against its account, and the typed
    // confirmation "LIVE <market>". Withdrawing always works: the market
    // closes to the public at once (it does not go to the LLC).
    async setDigitisationApollonLive(_: unknown, { market, live, confirm }: { market: string; live: boolean; confirm?: string | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const code = String(market ?? '').toUpperCase();
      if (!PILOT_MARKETS.includes(code as any)) badInput(`Not a pilot origin: ${code}.`);
      const current = await apollonLiveMarkets(prisma);
      if (live) {
        if (confirm !== `LIVE ${code}`) badInput(`Type "LIVE ${code}" to confirm live orders sold by Apollon Care AG in ${code}.`);
        if (!(await chPilotEnabled(prisma))) badInput('Switch the pilot on first.');
        if (!(await apollonPilotMarkets(prisma)).includes(code)) badInput(`${code} is not a pilot market.`);
        const key = merchantSecretKey('APOLLON_CH');
        if (!key || !keyIsLive(key)) badInput("Live orders need Apollon's live Stripe key.");
        const status = await pilotStatus(prisma);
        if (!status.accountVerified) badInput(`Apollon's Stripe account is not verified: ${status.problems.join(' ')}`);
      }
      // The live credentials this activation is made with: Stripe live key,
      // account and webhook secret, EasyPost live key. Changing any of them
      // later closes the market again.
      const fingerprint = live ? await currentLiveFingerprint(prisma) : null;
      if (live && !fingerprint) badInput("Live orders need Apollon's live Stripe key, account id and webhook secret, and the EasyPost live key.");
      const next = live ? [...new Set([...current, code])].sort() : current.filter((entry) => entry !== code);
      await saveLiveMarkets(prisma, user!.id, current, next, fingerprint ? { market: code, value: fingerprint } : undefined);
      return pilotStatus(prisma);
    },

    // Check-in at the lab: how many items arrived, and their condition.
    async receiveDigitisationParcel(_: unknown, { number, itemCount, note }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      if (!RECEIVABLE.includes(order.status)) badInput('Only a parcel on its way to (or just delivered at) the lab can be checked in.');
      if (order.events.some((event: any) => event.type === 'INTAKE')) badInput('This parcel is checked in already.');
      const counted = Math.trunc(Number(itemCount));
      if (!Number.isInteger(counted) || counted < 0 || counted > 1000) badInput('Enter how many items arrived.');
      const ordered = Number((order.quote as any)?.itemCount ?? 0);
      const condition = note ? String(note).trim().slice(0, 2000) : '';
      await prisma.$transaction(async (tx: any) => {
        if (order.status !== 'RECEIVED') {
          const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: order.status }, data: { status: 'RECEIVED' } });
          if (!moved.count) badInput('The order changed meanwhile - please reload.');
        }
        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            type: 'INTAKE',
            actorId: user!.id,
            message:
              counted === ordered
                ? `We have checked in your parcel: all ${counted} item${counted === 1 ? '' : 's'} arrived.`
                : `We have checked in your parcel: ${counted} item${counted === 1 ? '' : 's'} arrived, your order lists ${ordered}. We will contact you about the difference.`,
            data: { counted, ordered },
          },
        });
        if (condition) await tx.orderEvent.create({ data: { orderId: order.id, type: 'CONDITION_NOTE', customerVisible: false, actorId: user!.id, message: condition } });
        await queueCustomerMail(tx, 'PARCEL_RECEIVED', { ...order, status: 'RECEIVED' }, { itemCount: String(counted) });
      });
      return reload(prisma, number, user!);
    },

    // The lab's working steps: start, quality check, files ready.
    async advanceDigitisationOrder(_: unknown, { number, status }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      const next = String(status);
      const from = LAB_STEPS[next];
      if (!from) badInput('The lab can move an order to IN_PROGRESS, QUALITY_CHECK or FILES_READY.');
      if (!from.includes(order.status)) badInput(`An order in ${order.status} cannot move to ${next}.`);
      if (next === 'IN_PROGRESS' && !order.events.some((event: any) => event.type === 'INTAKE')) badInput('Check the parcel in first (count the items).');
      if (next === 'FILES_READY' && !order.libraryItems.some((item: any) => !item.hiddenAt && item.uploadedById === order.userId)) {
        badInput('Attach at least one recording before marking the files ready.');
      }
      await prisma.$transaction(async (tx: any) => {
        const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: order.status }, data: { status: next } });
        if (!moved.count) badInput('The order changed meanwhile - please reload.');
        await tx.orderEvent.create({ data: { orderId: order.id, type: next, actorId: user!.id, message: STEP_MESSAGES[next] } });
        if (next === 'FILES_READY') {
          await queueCustomerMail(tx, 'FILES_READY', { ...order, status: next }, { libraryUrl: `${process.env.FRONTEND_URL ?? ''}/library?view=mine` });
          // Originals back with the customer's own carrier: we need their label.
          if (order.returnMethod === 'OWN_LABEL' && !order.returnLabel) {
            await tx.orderEvent.create({ data: { orderId: order.id, type: 'RETURN_LABEL_NEEDED', actorId: user!.id, message: 'To get your originals back, upload the prepaid return label of your carrier on this page.' } });
            await queueCustomerMail(tx, 'RETURN_LABEL_NEEDED', { ...order, status: next }, {});
          }
        }
      });
      return reload(prisma, number, user!);
    },

    // One transfer (a tape side, an LP, a CD...) as a PRIVATE Library item
    // owned by the customer: the lab uploads the audio (LIBRARY_RECORDING
    // uploads of the admin), the customer alone (and admins) can play it.
    async addDigitisationRecording(_: unknown, { number, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      if (!['IN_PROGRESS', 'QUALITY_CHECK'].includes(order.status)) badInput('Recordings are added while the order is in progress or in quality check.');
      if (!libraryMediaStoreConfigured()) badInput('Recording storage is not configured on this deployment.');
      const title = String(input?.title ?? '').trim().slice(0, 300);
      if (!title) badInput('Give the recording a title (e.g. "Tape 1, side A").');
      const performers = String(input?.performers ?? '').trim().slice(0, 300) || null;
      const date = String(input?.date ?? '').trim().slice(0, 40) || null;
      const files = await ingestUploadedTracks(prisma as any, user!.id, input?.tracks, title);
      const now = new Date();
      const item = await prisma.$transaction(async (tx: any) => {
        const created = await tx.libraryItem.create({
          data: {
            source: 'UPLOAD',
            ark: randomUUID(),
            category: 'AUDIO_RECORDING',
            title,
            creator: String(input?.composer ?? '').trim().slice(0, 200) || 'Private recording',
            performers,
            documentType: `Digitised for you - order ${order.number}`,
            // year is generated from date by the database.
            date,
            description: null,
            isPublicDomainWork: false,
            permalink: '',
            files: files.map(({ label, sourceUrl, contentType, durationSeconds }) => ({ label, sourceUrl, contentType, durationSeconds })),
            license: 'Private - all rights stay with the customer',
            attribution: 'Digitised for the owner of this recording',
            classifiedAt: now,
            mirroredAt: now,
            uploadedById: order.userId,
            visibility: 'PRIVATE',
            digitisationOrderId: order.id,
            media: {
              create: files.map((file, position) => ({ kind: 'FILE', position, label: file.label, durationSeconds: file.durationSeconds, sha256: file.sha256, sourceUrl: file.sourceUrl })),
            },
          },
        });
        const linked = await tx.libraryItem.update({ where: { id: created.id }, data: { permalink: libraryShareUrl(created.shortId) } });
        await tx.orderEvent.create({ data: { orderId: order.id, type: 'RECORDING_ADDED', customerVisible: false, actorId: user!.id, message: `Recording added: ${title} (${files.length} file${files.length === 1 ? '' : 's'})`, data: { itemId: created.id } } });
        return linked;
      });
      for (const file of files) await deleteStoredUpload(file.key).catch((error) => logger.warn({ error, key: file.key }, 'Uploaded master copy not removed'));
      logger.info({ order: order.number, itemId: item.id, files: files.length }, 'Digitised recording added');
      return reload(prisma, number, user!);
    },

    // Originals back on the customer's own label (returnMethod OWN_LABEL):
    // the lab packs the box, prints the customer's label and hands the
    // parcel to their carrier. We cannot follow it, so the order completes.
    async handOverDigitisationReturn(_: unknown, { number, note }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      if (order.returnMethod !== 'OWN_LABEL') badInput('This order goes back on our return label - buy it instead.');
      if (order.status !== 'FILES_READY') badInput('Mark the files ready first.');
      const label = order.returnLabel as any;
      if (!label?.sha256) badInput('The customer has not uploaded their return label yet.');
      const carrier = String(label.carrier ?? '').trim() || 'your carrier';
      const tracking = String(label.trackingNumber ?? '').trim();
      await prisma.$transaction(async (tx: any) => {
        const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: 'FILES_READY' }, data: { status: 'COMPLETED' } });
        if (!moved.count) badInput('The order changed meanwhile - please reload.');
        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            type: 'RETURN_SHIPPED',
            actorId: user!.id,
            message: `We handed your originals to ${carrier} with your label${tracking ? ` (tracking ${tracking})` : ''}. Your order is complete.`,
            data: note ? { note: String(note).slice(0, 500) } : undefined,
          },
        });
        await queueCustomerMail(tx, 'RETURN_SHIPPED', { ...order, status: 'COMPLETED' }, { carrier, trackingUrl: tracking || 'see your carrier' });
      });
      return reload(prisma, number, user!);
    },

    // DONATE / DISPOSE: the originals are passed on or recycled, there is no
    // return shipment; the order is complete once the files are ready.
    async completeDigitisationOrder(_: unknown, { number, note }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      if (order.originalsChoice === 'RETURN') badInput('The customer wants the originals back - send them with a return label.');
      if (order.status !== 'FILES_READY') badInput('Mark the files ready first.');
      const decision = order.originalsChoice === 'DONATE' ? 'donated' : 'recycled responsibly';
      await prisma.$transaction(async (tx: any) => {
        const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: 'FILES_READY' }, data: { status: 'COMPLETED' } });
        if (!moved.count) badInput('The order changed meanwhile - please reload.');
        await tx.orderEvent.create({
          data: { orderId: order.id, type: order.originalsChoice === 'DONATE' ? 'ORIGINALS_DONATED' : 'ORIGINALS_DISPOSED', actorId: user!.id, message: `As you asked, your originals have been ${decision}. Your order is complete.`, data: note ? { note: String(note).slice(0, 500) } : undefined },
        });
        await queueCustomerMail(tx, 'ORIGINALS_DONATED', { ...order, status: 'COMPLETED' }, { decision });
      });
      return reload(prisma, number, user!);
    },
  },
};

