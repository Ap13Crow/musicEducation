import { randomUUID } from 'node:crypto';
import { GraphQLError } from 'graphql';
import { requireRole } from '../middleware/auth.js';
import type { GraphQLContext } from '../types.js';
import { auditAdminChange } from '../lib/adminAudit.js';
import {
  CH_PILOT_SETTING,
  chPilotEnabled,
  keyIsLive,
  merchantAccountId,
  merchantSecretKey,
  merchantWebhookSecret,
  pilotShipping,
  verifyMerchantAccount,
} from '../lib/digitisationMerchants.js';
import { ShippingInputError, type Leg } from '../lib/digitisationShipping.js';
import { queueCustomerMail } from '../lib/digitisationShippingService.js';
import { applySwissPostScan, attachSwissPostLabel, swissPostProvider } from '../lib/swissPostPilot.js';
import { ingestUploadedTracks } from '../lib/libraryRecordings.js';
import { deleteStoredUpload, libraryMediaStoreConfigured, readStoredUpload } from '../lib/libraryMediaStore.js';
import { isOwnedUploadUrl, localKeyFromUrl } from '../lib/storage.js';
import { libraryShareUrl } from '../lib/libraryLinks.js';
import { loadOrder, presentOrder } from './digitisationOrders.js';
import { logger } from '../utils/logger.js';

// The lab side of a digitisation order (admin only), plus the Swiss pilot's
// launch switch and Swiss Post labels (docs/plans/digitisation-service.md):
//   receive the parcel -> start -> attach the transfers (private Library
//   items owned by the customer) -> quality check -> files ready ->
//   return label (RETURN) or donation/disposal (DONATE / DISPOSE).
// Every step writes an OrderEvent; customer-visible ones also e-mail.

type Prisma = GraphQLContext['prisma'];

const badInput = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};

const MAX_LABEL_BYTES = 5 * 1024 * 1024;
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
const RECEIVABLE = ['PICKUP_BOOKED', 'LABEL_READY', 'IN_TRANSIT', 'RECEIVED'];

async function reload(prisma: Prisma, number: string, user: { id: string; role: string }) {
  return presentOrder(await loadOrder(prisma, number, user), user);
}

async function pilotStatus(prisma: Prisma) {
  const key = merchantSecretKey('APOLLON_CH');
  const problems: string[] = [];
  if (!key) problems.push('STRIPE_APOLLON_CH_SECRET_KEY is not set (or equals the shared STRIPE_SECRET_KEY).');
  if (!merchantAccountId('APOLLON_CH')) problems.push('STRIPE_APOLLON_CH_ACCOUNT_ID is not set.');
  if (!merchantWebhookSecret('APOLLON_CH')) problems.push('STRIPE_APOLLON_CH_WEBHOOK_SECRET is not set - payments would only be confirmed on the success page.');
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
  const shipping = await pilotShipping(prisma);
  return {
    enabled: await chPilotEnabled(prisma),
    stripeConfigured: Boolean(key && merchantAccountId('APOLLON_CH')),
    stripeMode: key ? (keyIsLive(key) ? 'LIVE' : 'TEST') : null,
    accountVerified,
    webhookConfigured: Boolean(merchantWebhookSecret('APOLLON_CH')),
    swissPostApiConnected: swissPostProvider.configured(),
    pickupEnabled: false,
    shipping,
    problems,
  };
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

    // Swiss pilot: attach a Swiss Post label (PDF from requestUploadUrl
    // purpose SHIPPING_LABEL, optional) and its tracking number.
    async attachDigitisationLabel(_: unknown, { number, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const order = await loadOrder(prisma, number, user!);
      const direction = String(input?.direction ?? '') as Leg;
      if (direction !== 'INBOUND' && direction !== 'RETURN') badInput('Direction must be INBOUND or RETURN.');
      let labelPdf: Buffer | null = null;
      let uploadKey: string | null = null;
      if (input?.labelFileUrl) {
        uploadKey = localKeyFromUrl(String(input.labelFileUrl));
        if (!uploadKey || !isOwnedUploadUrl(String(input.labelFileUrl), 'SHIPPING_LABEL', user!.id)) badInput('The label must come from requestUploadUrl(purpose: SHIPPING_LABEL).');
        if (!libraryMediaStoreConfigured()) badInput('File storage is not configured.');
        labelPdf = (await readStoredUpload(uploadKey!, MAX_LABEL_BYTES).catch(() => badInput('The label was not uploaded completely - please upload it again.'))).bytes;
      }
      try {
        await attachSwissPostLabel(prisma, order, { direction, trackingCode: input?.trackingCode, service: input?.service ?? null, labelPdf, actorId: user!.id });
      } catch (error) {
        if (error instanceof ShippingInputError) badInput(error.message);
        throw error;
      }
      if (uploadKey) await deleteStoredUpload(uploadKey).catch((error) => logger.warn({ error }, 'Uploaded label copy not removed'));
      return reload(prisma, number, user!);
    },

    // Swiss pilot: a tracking scan entered by the lab while the Swiss Post
    // API is not connected (drop-off seen, delivered, problem...).
    async recordDigitisationShipmentScan(_: unknown, { shipmentId, status, message, location }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const shipment = await prisma.digitisationShipment.findUnique({ where: { id: String(shipmentId) }, include: { order: true } });
      if (!shipment) badInput('Shipment not found.');
      try {
        await applySwissPostScan(prisma, shipment!.id, { status: String(status), message: String(message ?? status).trim() || String(status), at: new Date().toISOString(), location: location ?? null }, user!.id);
      } catch (error) {
        if (error instanceof ShippingInputError) badInput(error.message);
        throw error;
      }
      return reload(prisma, shipment!.order.number, user!);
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

