import type { PrismaClient } from '@my-music-coach/database';
import { ShippingInputError, isException, orderStatusAfterTracking, type Leg } from './digitisationShipping.js';
import { RETURN_READY_STATUSES, openSystemTicket, queueCustomerMail } from './digitisationShippingService.js';
import { pilotShipping } from './digitisationMerchants.js';
import { linkToken } from './signedLinks.js';
import { logger } from '../utils/logger.js';

// Shipping of the Swiss pilot (docs/plans/digitisation-service.md, "Swiss
// pilot"): tracked Swiss Post, never a courier pickup.
//  - Inbound: the customer gets a prepaid Swiss Post label and drops the
//    parcel at a post office. The order goes PAID -> LABEL_READY; it is
//    never marked PICKUP_BOOKED (pickup stays off until a carrier confirms
//    such a service).
//  - Return: a tracked Swiss Post parcel when the customer chose RETURN;
//    none for DONATE / DISPOSE.
//  - During the pilot an admin attaches the label (PDF + tracking number)
//    by hand, so the flow is testable without Swiss Post API keys. Once a
//    Swiss Post API client is configured (swissPostProvider), labels and
//    tracking come from it automatically through the same functions.
// The EasyPost flow (lib/digitisationShippingService.ts) is not used for
// these orders and is unchanged for every other order.

type Db = PrismaClient | any;

export const SWISS_POST = 'SwissPost';
export const SWISS_POST_TRACKING_URL = 'https://service.post.ch/ekp-web/ui/entry/search/';
const SCAN_STATUSES = ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'EXCEPTION', 'RETURNED'] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];

// Swiss Post parcel numbers: 18 digits for domestic parcels (printed as
// 99.00.123456.12345678), or an international S10 number (RR123456789CH).
export function normaliseSwissPostTracking(raw: unknown): string {
  const compact = String(raw ?? '').replace(/[\s.]/g, '').toUpperCase();
  if (/^\d{18}$/.test(compact) || /^[A-Z]{2}\d{9}CH$/.test(compact)) return compact;
  throw new ShippingInputError('This is not a Swiss Post tracking number (18 digits, or an international number ending in CH).');
}

export function swissPostTrackingUrl(code: string): string {
  return `${SWISS_POST_TRACKING_URL}${encodeURIComponent(code)}`;
}

// ── Swiss Post API (not connected yet) ──────────────────────────────────────
// The live client is written once Swiss Post issues API credentials for
// Apollon Care AG (see the plan's settings list). Until then configured()
// is false and an admin attaches labels; tests replace this object.
export type SwissPostLabel = { trackingCode: string; labelPdf: Buffer | null; service: string };
export type SwissPostScan = { status: string; message: string; at: string; location?: string | null };
export const swissPostProvider = {
  configured(): boolean {
    return false;
  },
  async createLabel(_input: { orderNumber: string; direction: Leg; from: any; to: any; service: string }): Promise<SwissPostLabel> {
    throw new ShippingInputError('The Swiss Post API is not connected - attach the label by hand.');
  },
  async track(_trackingCode: string): Promise<SwissPostScan[]> {
    return [];
  },
};

// Storing a label PDF in the Library store; replaced in tests.
export const labelStore = {
  async put(prisma: Db, bytes: Buffer): Promise<string> {
    const { storeLibraryObject } = await import('./libraryMediaStore.js');
    return storeLibraryObject(prisma, bytes, 'application/pdf');
  },
};

export function labelPath(shipmentId: string): string {
  return `/api/digitisation/shipments/${shipmentId}/label?t=${linkToken('shipment-label', shipmentId)}`;
}

// Attaches a Swiss Post label to a pilot order (admin by hand, or the
// provider). Inbound: PAID -> LABEL_READY. Return: -> RETURN_SHIPPED.
export async function attachSwissPostLabel(
  prisma: Db,
  order: any,
  input: { direction: Leg; trackingCode: string; service?: string | null; labelPdf?: Buffer | null; actorId: string | null },
): Promise<any> {
  if (order.deliveryMethod !== 'SWISS_POST_DROPOFF') {
    throw new ShippingInputError('Only Swiss pilot orders get Swiss Post labels; this order ships with the courier flow.');
  }
  const trackingCode = normaliseSwissPostTracking(input.trackingCode);
  const settings = await pilotShipping(prisma);
  const service = (input.service ?? '').trim().slice(0, 80) || (input.direction === 'INBOUND' ? settings.inboundService : settings.returnService);
  if (input.labelPdf && input.labelPdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new ShippingInputError('The label is not a PDF.');

  if (input.direction === 'INBOUND') {
    if (order.status !== 'PAID') throw new ShippingInputError('The pickup label can be attached once the order is paid (and only once).');
  } else {
    if (order.originalsChoice !== 'RETURN') throw new ShippingInputError(`The customer chose to ${order.originalsChoice === 'DONATE' ? 'donate' : 'dispose of'} the originals - there is no return shipment.`);
    if (!RETURN_READY_STATUSES.includes(order.status)) throw new ShippingInputError('The originals can be sent back once the parcel has arrived at the lab.');
  }
  const existing = await prisma.digitisationShipment.findFirst({ where: { orderId: order.id, direction: input.direction, status: { not: 'CANCELLED' } } });
  if (existing) throw new ShippingInputError(`A ${input.direction === 'INBOUND' ? 'pickup' : 'return'} label exists already.`);

  const labelSha256 = input.labelPdf ? await labelStore.put(prisma, input.labelPdf) : null;
  const nextStatus = input.direction === 'INBOUND' ? 'LABEL_READY' : 'RETURN_SHIPPED';
  const trackingUrl = swissPostTrackingUrl(trackingCode);
  const carrier = `Swiss Post ${service}`;

  return prisma.$transaction(async (tx: any) => {
    const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: order.status }, data: { status: nextStatus } });
    if (!moved.count) throw new ShippingInputError('The order changed meanwhile - please reload.');
    const row = await tx.digitisationShipment.create({
      data: {
        orderId: order.id,
        direction: input.direction,
        provider: 'SWISS_POST',
        mode: 'MANUAL',
        carrier: SWISS_POST,
        service,
        trackingCode,
        trackingUrl,
        labelSha256,
        status: 'LABEL_PURCHASED',
        events: [{ at: new Date().toISOString(), status: 'LABEL_PURCHASED', message: `${carrier} label ${input.actorId ? 'attached by the lab' : 'created'}` }],
      },
    });
    if (input.direction === 'INBOUND') {
      await tx.orderEvent.create({
        data: {
          orderId: order.id,
          type: 'LABEL_READY',
          actorId: input.actorId,
          message: `Your prepaid ${carrier} label is ready. Print it and the packing slip from this page and drop the parcel at any Swiss post office. Tracking number ${trackingCode}.`,
          data: { shipmentId: row.id, trackingCode },
        },
      });
      await queueCustomerMail(tx, 'LABEL_READY', { ...order, status: nextStatus }, { carrier, trackingUrl });
    } else {
      await tx.orderEvent.create({
        data: {
          orderId: order.id,
          type: 'RETURN_SHIPPED',
          actorId: input.actorId,
          message: `Your originals are on their way back with ${carrier}. Tracking number ${trackingCode}.`,
          data: { shipmentId: row.id, trackingCode },
        },
      });
      await queueCustomerMail(tx, 'RETURN_SHIPPED', { ...order, status: nextStatus }, { carrier, trackingUrl });
    }
    return row;
  });
}

const ORDER_MESSAGES: Record<string, string> = {
  IN_TRANSIT: 'Swiss Post has your parcel - it is on its way to our studio.',
  RECEIVED: 'Your parcel was delivered to our studio. We will check it in shortly.',
  COMPLETED: 'Your originals were delivered back to you. Thank you for trusting us with your recordings!',
};

// One tracking scan of a Swiss Post shipment (an admin entering it during
// the pilot, or the provider's tracking). Repeated scans are harmless.
export async function applySwissPostScan(prisma: Db, shipmentId: string, scan: SwissPostScan, actorId: string | null = null): Promise<'ok' | 'duplicate'> {
  const status = String(scan.status ?? '').toUpperCase() as ScanStatus;
  if (!SCAN_STATUSES.includes(status)) throw new ShippingInputError(`Unknown scan status "${scan.status}".`);
  const shipment = await prisma.digitisationShipment.findUnique({ where: { id: shipmentId }, include: { order: true } });
  if (!shipment || shipment.provider !== 'SWISS_POST') throw new ShippingInputError('No Swiss Post shipment with this id.');
  const history: any[] = Array.isArray(shipment.events) ? shipment.events : [];
  const entry = { at: scan.at || new Date().toISOString(), status, message: String(scan.message ?? status).slice(0, 300), location: scan.location ?? null };
  if (history.some((old) => old.at === entry.at && old.status === entry.status && old.message === entry.message)) return 'duplicate';
  const wasException = isException(shipment.status);
  const terminal = shipment.status === 'DELIVERED' && status !== 'DELIVERED';

  await prisma.$transaction(async (tx: any) => {
    await tx.digitisationShipment.update({
      where: { id: shipment.id },
      data: { status: terminal ? shipment.status : status, events: [...history, entry].slice(-50) },
    });
    const order = shipment.order;
    const next = orderStatusAfterTracking(shipment.direction as Leg, status, order.status);
    if (next) {
      const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: order.status }, data: { status: next } });
      if (moved.count) {
        await tx.orderEvent.create({ data: { orderId: order.id, type: next, actorId, message: ORDER_MESSAGES[next] ?? next, data: { trackingCode: shipment.trackingCode, carrierStatus: status } } });
      }
    }
    if (isException(status) && !wasException) {
      await tx.orderEvent.create({
        data: { orderId: order.id, type: 'DELIVERY_PROBLEM', message: 'Swiss Post reports a problem with the parcel. Our team is looking into it and will contact you.', data: { carrierStatus: status, detail: entry.message } },
      });
      await openSystemTicket(
        tx,
        order,
        `${shipment.direction === 'INBOUND' ? 'Inbound parcel' : 'Return parcel'} problem: ${status}`,
        `Swiss Post reported "${status}" for ${shipment.trackingCode}.\n\nLast scan: ${entry.message}${entry.location ? ` (${entry.location})` : ''}\nTracking: ${shipment.trackingUrl ?? '-'}`,
      );
    }
  });
  return 'ok';
}

// After payment: with a connected Swiss Post API, create the inbound label
// right away. Without one, the order waits in PAID for an admin to attach
// the label (the admin order list shows it).
export async function createPilotInboundLabel(prisma: Db, orderId: string): Promise<'created' | 'manual' | 'skipped'> {
  if (!swissPostProvider.configured()) return 'manual';
  const order = await prisma.digitisationOrder.findUnique({ where: { id: orderId }, include: { lines: true, user: { select: { email: true, profile: { select: { displayName: true, notificationEmail: true } } } } } });
  if (!order || order.status !== 'PAID' || order.deliveryMethod !== 'SWISS_POST_DROPOFF') return 'skipped';
  const lab = await prisma.digitisationLab.findUnique({ where: { code: order.labCode } });
  const settings = await pilotShipping(prisma);
  try {
    const label = await swissPostProvider.createLabel({ orderNumber: order.number, direction: 'INBOUND', from: order.pickupAddress, to: lab, service: settings.inboundService });
    await attachSwissPostLabel(prisma, order, { direction: 'INBOUND', trackingCode: label.trackingCode, service: label.service, labelPdf: label.labelPdf, actorId: null });
    return 'created';
  } catch (error: any) {
    logger.warn({ order: order.number, error: error?.message }, 'Swiss Post label could not be created - attach it by hand');
    await prisma.orderEvent.create({ data: { orderId: order.id, type: 'SHIPPING_ERROR', customerVisible: false, message: `Swiss Post label failed: ${String(error?.message ?? error).slice(0, 400)} - attach it by hand.` } });
    return 'manual';
  }
}

// Polls Swiss Post tracking for open pilot shipments (only when the API is
// connected).
export async function pollSwissPostTracking(prisma: Db): Promise<number> {
  if (!swissPostProvider.configured()) return 0;
  const open = await prisma.digitisationShipment.findMany({ where: { provider: 'SWISS_POST', status: { notIn: ['DELIVERED', 'CANCELLED', 'RETURNED'] } }, take: 50 });
  let applied = 0;
  for (const shipment of open) {
    try {
      for (const scan of await swissPostProvider.track(shipment.trackingCode)) {
        if ((await applySwissPostScan(prisma, shipment.id, scan)) === 'ok') applied++;
      }
    } catch (error: any) {
      logger.warn({ shipment: shipment.id, error: error?.message }, 'Swiss Post tracking failed');
    }
  }
  return applied;
}
