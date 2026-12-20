import type { PrismaClient } from '@my-music-coach/database';
import { EasyPostClient, EasyPostError, verifyEasyPostSignature, type EpRate, type EpShipment } from './shipping/easypost.js';
import { activeMode, logisticsApiKey, type CredentialMode } from './logisticsCredentials.js';
import { decryptSecret } from './secretBox.js';
import { convertCents, fxTable } from './fxRates.js';
import {
  MAX_SHIPPING_ATTEMPTS,
  RATE_QUOTE_MINUTES,
  SHIPMENT_STATUS_LABELS,
  ShippingInputError,
  customsFor,
  insuranceUsd,
  isException,
  labEpAddress,
  maxItemsPerParcel,
  nextRetryAt,
  orderStatusAfterTracking,
  parcelFor,
  pickRates,
  pickupWindow,
  rateAllowed,
  rateCents,
  rateLabel,
  shipmentStatusFor,
  shippingHash,
  toEpAddress,
  type Leg,
} from './digitisationShipping.js';
import type { PostalAddress } from './digitisationOrders.js';
import type { ParcelPreset } from './digitisationLabs.js';
import { digitisationOrderMail } from './digitisationMail.js';
import { enqueueMail, recipientAddresses } from './mailOutbox.js';
import { firstResponseDue, formatTicketNumber } from './supportTickets.js';
import { queueStaffTicketMail } from './supportMail.js';
import { getFrontendUrl } from '../resolvers/payments.js';
import { logger } from '../utils/logger.js';

// Courier shipping of the digitisation service (slice 4), the EasyPost and
// database side:
//  - quoteShipping: live rates at checkout, snapshotted as
//    DigitisationRateQuote rows the order refers to;
//  - runShippingBookings: after payment, buy the pickup label and book the
//    courier, with retries; after the last failure the order goes ON_HOLD
//    and a support ticket is opened for the team;
//  - buyReturnLabel: the admin sends the originals back;
//  - handleEasyPostWebhook: tracker updates move the order along and open
//    a ticket on a delivery problem.
// New orders no longer use pickups: they ship with a prepaid drop-off label
// (lib/digitisationDropOff.ts). quoteShipping, bookInbound and
// buyReturnLabel serve only the courier orders placed before that.

type Db = PrismaClient | any;

export class ShippingUnavailableError extends Error {}

// Overridable in tests (no real EasyPost calls there).
export const easypostProvider = {
  client(apiKey: string): EasyPostClient {
    return new EasyPostClient(apiKey);
  },
};

export async function easypostFor(prisma: Db, mode?: CredentialMode) {
  const key = await logisticsApiKey(prisma, 'EASYPOST', mode);
  if (!key) throw new ShippingUnavailableError(`No EasyPost ${mode ?? 'active'} API key is configured (Admin > Digitisation > API keys).`);
  return { client: easypostProvider.client(key.apiKey), mode: key.mode };
}

const withBuffer = (cents: number, percent: number) => Math.round((cents * (100 + percent)) / 100);

export type ShippingOption = {
  id: string;
  leg: Leg;
  carrier: string;
  service: string;
  label: string;
  deliveryDays: number | null;
  amountCents: number;
  currency: string;
};

export type MediaLine = { sku: string; quantity: number };

type QuoteInput = {
  userId: string | null;
  lab: { code: string; name: string; legalName?: string | null; street1?: string | null; street2?: string | null; postalCode?: string | null; city?: string | null; region?: string | null; country: string; phone?: string | null; email?: string | null; inboundServices: string[]; returnServices: string[]; parcelPresets: unknown };
  currency: string;
  itemCount: number;
  media: MediaLine[];
  originals: string;
  pickupAddress: PostalAddress;
  returnAddress: PostalAddress | null;
  declaredValueCents: number;
  bufferPercent: number;
};

export function quoteHash(input: Pick<QuoteInput, 'lab' | 'media' | 'pickupAddress' | 'returnAddress' | 'originals' | 'currency'>): string {
  return shippingHash({
    lab: input.lab.code,
    media: input.media.filter((line) => line.quantity > 0).sort((a, b) => a.sku.localeCompare(b.sku)),
    pickup: input.pickupAddress,
    ret: input.originals === 'RETURN' ? input.returnAddress ?? input.pickupAddress : null,
    currency: input.currency,
  });
}

function presentQuote(row: any): ShippingOption {
  return {
    id: row.id,
    leg: row.leg,
    carrier: row.carrier,
    service: row.service,
    label: rateLabel(row.carrier, row.service),
    deliveryDays: row.deliveryDays,
    amountCents: row.amountCents,
    currency: row.currency,
  };
}

async function toUsdCents(cents: number, currency: string) {
  return convertCents(cents, currency, 'USD', await fxTable());
}

// Live rates for both legs. Rates for the same addresses and items are
// reused while they are fresh, so typing does not hammer EasyPost.
export async function quoteShipping(prisma: Db, input: QuoteInput): Promise<{ inbound: ShippingOption[]; returnOptions: ShippingOption[]; problems: string[]; mode: CredentialMode }> {
  const problems: string[] = [];
  const presets = (Array.isArray(input.lab.parcelPresets) ? input.lab.parcelPresets : []) as ParcelPreset[];
  const parcel = parcelFor(presets, input.itemCount);
  if (!parcel) {
    return { inbound: [], returnOptions: [], problems: [`We can collect up to ${maxItemsPerParcel(presets)} items in one parcel - please contact us for larger collections.`], mode: await activeMode(prisma, 'EASYPOST') };
  }
  const { client, mode } = await easypostFor(prisma);
  const hash = quoteHash(input);
  const now = new Date();
  const fresh = await prisma.digitisationRateQuote.findMany({
    where: { userId: input.userId, addressHash: hash, mode, expiresAt: { gt: new Date(now.getTime() + 30 * 60_000) } },
    orderBy: { amountCents: 'asc' },
  });
  const wantReturn = input.originals === 'RETURN';
  const freshInbound = fresh.filter((row: any) => row.leg === 'INBOUND');
  const freshReturn = fresh.filter((row: any) => row.leg === 'RETURN');
  if (freshInbound.length && (!wantReturn || freshReturn.length)) {
    return { inbound: freshInbound.map(presentQuote), returnOptions: wantReturn ? freshReturn.map(presentQuote) : [], problems, mode };
  }

  const labAddress = labEpAddress(input.lab);
  const declaredUsd = await toUsdCents(input.declaredValueCents, input.currency);
  const fx = await fxTable();
  const expiresAt = new Date(now.getTime() + RATE_QUOTE_MINUTES * 60_000);

  async function leg(legName: Leg, from: PostalAddress | null, to: PostalAddress | null) {
    const fromEp = from ? toEpAddress(from) : labAddress;
    const toEp = to ? toEpAddress(to) : labAddress;
    const customs = customsFor({
      fromCountry: fromEp.country,
      toCountry: toEp.country,
      leg: legName,
      media: input.media,
      declaredValueUsdCents: declaredUsd,
      signer: (from ?? to)!.name,
    });
    let shipment: EpShipment;
    try {
      // US addresses are checked for deliverability (USPS/UPS data); a
      // pickup at an address the courier cannot find would fail after payment.
      const customer = legName === 'INBOUND' ? fromEp : toEp;
      const verify = customer.country === 'US';
      shipment = await client.createShipment({
        from: fromEp,
        to: toEp,
        parcel: parcel!.parcel,
        customs,
        reference: `quote-${hash.slice(0, 12)}`,
        verifyFrom: verify && legName === 'INBOUND',
        verifyTo: verify && legName === 'RETURN',
      });
    } catch (error) {
      if (error instanceof EasyPostError && error.status < 500) {
        problems.push(legName === 'INBOUND' ? `The courier could not use the pickup address: ${error.message}` : `The courier could not use the return address: ${error.message}`);
        return [];
      }
      throw error;
    }
    const verification = (legName === 'INBOUND' ? shipment.from_address : shipment.to_address)?.verifications?.delivery;
    if (verification && !verification.success) {
      const why = (verification.errors ?? []).map((entry) => entry.message).filter(Boolean).join(', ') || 'address not found';
      problems.push(`The courier cannot find the ${legName === 'INBOUND' ? 'pickup' : 'return'} address (${why}). Please check the street, house number, apartment or suite, and ZIP code.`);
      return [];
    }
    const allowed = legName === 'INBOUND' ? input.lab.inboundServices : input.lab.returnServices;
    const picked = pickRates(shipment.rates ?? [], allowed);
    if (!picked.length) {
      logger.warn({ leg: legName, lab: input.lab.code, messages: shipment.messages }, 'No courier rates for digitisation shipment');
      problems.push(
        legName === 'INBOUND'
          ? 'No courier can collect from this address at the moment. Please check the address or contact us.'
          : 'No courier can deliver the return to this address at the moment. Please check the address or contact us.',
      );
      return [];
    }
    const rows = [];
    for (const rate of picked) {
      const amount = withBuffer(convertCents(rateCents(rate), rate.currency, input.currency, fx), input.bufferPercent);
      rows.push(
        await prisma.digitisationRateQuote.create({
          data: {
            userId: input.userId,
            leg: legName,
            mode,
            labCode: input.lab.code,
            easypostShipmentId: shipment.id,
            easypostRateId: rate.id,
            carrier: rate.carrier,
            service: rate.service,
            deliveryDays: rate.delivery_days ?? null,
            rawCents: rateCents(rate),
            rawCurrency: rate.currency,
            amountCents: amount,
            currency: input.currency,
            addressHash: hash,
            expiresAt,
          },
        }),
      );
    }
    return rows.map(presentQuote);
  }

  const inbound = await leg('INBOUND', input.pickupAddress, null);
  const returnOptions = wantReturn ? await leg('RETURN', null, input.returnAddress ?? input.pickupAddress) : [];
  return { inbound, returnOptions, problems, mode };
}

// The rate quotes chosen at checkout, checked against the order: same
// customer, lab, currency, addresses and items, and still valid.
export async function chosenRates(
  prisma: Db,
  input: { userId: string | null; inboundRateId?: string | null; returnRateId?: string | null; labCode: string; currency: string; hash: string | null; wantReturn: boolean; now?: Date },
): Promise<{ inbound: any | null; ret: any | null; problem: string | null }> {
  const ids = [input.inboundRateId, input.returnRateId].filter(Boolean).map(String);
  if (!ids.length) return { inbound: null, ret: null, problem: null };
  const rows = await prisma.digitisationRateQuote.findMany({ where: { id: { in: ids } } });
  const now = input.now ?? new Date();
  const valid = (row: any, leg: Leg) =>
    row &&
    row.leg === leg &&
    row.userId === input.userId &&
    row.labCode === input.labCode &&
    row.currency === input.currency &&
    (input.hash === null || row.addressHash === input.hash) &&
    row.expiresAt > now;
  const inbound = rows.find((row: any) => row.id === input.inboundRateId) ?? null;
  const ret = rows.find((row: any) => row.id === input.returnRateId) ?? null;
  if (input.inboundRateId && !valid(inbound, 'INBOUND')) return { inbound: null, ret: null, problem: 'The courier price has expired or the address changed - please choose the courier again.' };
  if (input.wantReturn && input.returnRateId && !valid(ret, 'RETURN')) return { inbound: null, ret: null, problem: 'The return courier price has expired or the address changed - please choose it again.' };
  return { inbound, ret: input.wantReturn ? ret : null, problem: null };
}

export function rateSnapshot(row: any) {
  return {
    rateQuoteId: row.id,
    mode: row.mode,
    shipmentId: row.easypostShipmentId,
    rateId: row.easypostRateId,
    carrier: row.carrier,
    service: row.service,
    amountCents: row.amountCents,
    rawCents: row.rawCents,
    rawCurrency: row.rawCurrency,
  };
}

// ── Support tickets for problems ───────────────────────────────────────────
export async function openSystemTicket(tx: any, order: any, subject: string, body: string) {
  const now = new Date();
  const [{ nextval }] = await tx.$queryRaw`SELECT nextval('"SupportTicket_number_seq"')::int AS nextval`;
  const ticket = await tx.supportTicket.create({
    data: {
      number: formatTicketNumber(now.getUTCFullYear(), Number(nextval)),
      userId: order.userId,
      type: 'DELIVERY',
      subject: subject.slice(0, 200),
      status: 'OPEN',
      priority: 'HIGH',
      orderId: order.id,
      firstResponseDueAt: firstResponseDue(now),
      messages: { create: [{ authorType: 'SYSTEM', body, internal: true }] },
      events: { create: [{ actorType: 'SYSTEM', field: 'created', after: 'DELIVERY' }] },
    },
  });
  await tx.orderEvent.create({
    data: { orderId: order.id, type: 'SUPPORT_OPENED', customerVisible: false, message: `Support ticket ${ticket.number} opened automatically: ${subject}`, data: { ticket: ticket.number } },
  });
  await queueStaffTicketMail(tx, ticket, `Automatic ticket for ${order.number}: ${subject}`, getFrontendUrl(), body);
  return ticket;
}

export async function queueCustomerMail(tx: any, kind: 'PICKUP_BOOKED' | 'RETURN_SHIPPED' | 'LABEL_READY' | 'PARCEL_RECEIVED' | 'FILES_READY' | 'ORIGINALS_DONATED' | 'RETURN_LABEL_NEEDED', order: any, values: Record<string, string>) {
  const user = order.user ?? (await tx.user.findUnique({ where: { id: order.userId }, select: { email: true, profile: { select: { displayName: true, notificationEmail: true } } } }));
  const recipients = recipientAddresses(user?.email ?? null, user?.profile?.notificationEmail);
  if (!recipients.length) return;
  const name = user?.profile?.displayName || user?.email?.split('@')[0] || 'there';
  const lines = order.lines ?? (await tx.digitisationOrderLine.findMany({ where: { orderId: order.id }, orderBy: { position: 'asc' } }));
  const { subject, html } = await digitisationOrderMail(tx, kind, { ...order, lines }, { name, ...values }, getFrontendUrl());
  await enqueueMail(tx, { kind: 'DIGITISATION', recipients, subject, html });
}

const formatDay = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });

// ── Buying a label ─────────────────────────────────────────────────────────
// Buys the chosen rate; if EasyPost no longer accepts it (rates expire),
// re-rates the shipment and buys the same carrier and service.
async function buyRate(client: EasyPostClient, shipmentId: string, rateId: string, carrier: string, service: string, insurance: string | null): Promise<EpShipment> {
  try {
    return await client.buyShipment(shipmentId, rateId, insurance);
  } catch (error) {
    if (!(error instanceof EasyPostError) || error.status >= 500) throw error;
    const { rates } = await client.rerateShipment(shipmentId);
    const same = (rates ?? []).find((rate: EpRate) => rate.carrier === carrier && rate.service === service);
    if (!same) throw new Error(`${rateLabel(carrier, service)} is no longer offered for this parcel (${error.message}).`);
    return client.buyShipment(shipmentId, same.id, insurance);
  }
}

function labelFields(bought: EpShipment) {
  return {
    trackingCode: bought.tracking_code ?? null,
    trackingUrl: bought.tracker?.public_url ?? null,
    labelUrl: bought.postage_label?.label_pdf_url || bought.postage_label?.label_url || null,
    costCents: bought.selected_rate ? rateCents(bought.selected_rate) : null,
    costCurrency: bought.selected_rate?.currency ?? null,
    easypostRateId: bought.selected_rate?.id ?? null,
  };
}

// Label + courier pickup for a paid order. Idempotent per step: a label
// bought on an earlier try is not bought again.
export async function bookInbound(prisma: Db, order: any): Promise<any> {
  const snapshot = order.quote?.shipping?.inbound;
  if (!snapshot?.shipmentId) throw new ShippingInputError('No courier was chosen at checkout - book the pickup by hand.');
  const { client } = await easypostFor(prisma, snapshot.mode);

  let shipment = await prisma.digitisationShipment.findUnique({ where: { easypostShipmentId: snapshot.shipmentId } });
  if (!shipment) {
    shipment = await prisma.digitisationShipment.create({
      data: { orderId: order.id, direction: 'INBOUND', mode: snapshot.mode, carrier: snapshot.carrier, service: snapshot.service, easypostShipmentId: snapshot.shipmentId, easypostRateId: snapshot.rateId },
    });
  }

  if (shipment.status === 'CREATED') {
    const declaredUsd = order.insured ? await toUsdCents(order.declaredValueCents, order.currency) : 0;
    const insurance = order.insured ? insuranceUsd(declaredUsd) : null;
    const bought = await buyRate(client, snapshot.shipmentId, snapshot.rateId, snapshot.carrier, snapshot.service, insurance);
    shipment = await prisma.digitisationShipment.update({
      where: { id: shipment.id },
      data: { status: 'LABEL_PURCHASED', ...labelFields(bought), insuredCents: insurance ? declaredUsd : null, lastError: null },
    });
  }

  if (shipment.status === 'LABEL_PURCHASED') {
    const window = pickupWindow(order.pickupDate);
    const pickup = shipment.easypostPickupId
      ? { id: shipment.easypostPickupId, pickup_rates: null as any }
      : await client.createPickup({
          shipmentId: snapshot.shipmentId,
          address: toEpAddress(order.pickupAddress),
          minDatetime: window.min,
          maxDatetime: window.max,
          instructions: `Parcel for order ${order.number}. Please ring the bell.`,
          reference: order.number,
        });
    if (!shipment.easypostPickupId) {
      shipment = await prisma.digitisationShipment.update({ where: { id: shipment.id }, data: { easypostPickupId: pickup.id } });
    }
    const rates = (pickup.pickup_rates as any[]) ?? [];
    // Prefer the carrier of the label, then the cheapest.
    const sorted = [...rates].sort((a, b) => Number(a.carrier !== snapshot.carrier) - Number(b.carrier !== snapshot.carrier) || Number(a.rate) - Number(b.rate));
    const choice = sorted[0];
    if (!choice) {
      throw new Error(`${rateLabel(snapshot.carrier, snapshot.service)} offers no pickup on ${order.pickupDate} for this address.`);
    }
    const booked = await client.buyPickup(pickup.id, choice.carrier, choice.service);
    shipment = await prisma.digitisationShipment.update({
      where: { id: shipment.id },
      data: {
        status: 'PICKUP_BOOKED',
        pickupConfirmation: booked.confirmation ?? null,
        events: [{ at: new Date().toISOString(), status: 'PICKUP_BOOKED', message: `Pickup booked for ${order.pickupDate}${booked.confirmation ? ` (confirmation ${booked.confirmation})` : ''}` }],
      },
    });
  }
  return shipment;
}

const ORDER_INCLUDE = { lines: true, user: { select: { email: true, profile: { select: { displayName: true, notificationEmail: true } } } } } as const;

// One pass of the booking job: every paid order whose pickup is not booked
// yet, with exponential retries. Each order is leased by a conditional
// update, so two API pods never book the same order twice.
export async function runShippingBookings(prisma: Db, now = new Date()): Promise<{ booked: number; failed: number; onHold: number }> {
  const result = { booked: 0, failed: 0, onHold: 0 };
  const due = await prisma.digitisationOrder.findMany({
    where: { status: 'PAID', deliveryMethod: 'COURIER_PICKUP', shippingAttempts: { lt: MAX_SHIPPING_ATTEMPTS }, OR: [{ shippingRetryAt: null }, { shippingRetryAt: { lte: now } }] },
    include: ORDER_INCLUDE,
    orderBy: { paidAt: 'asc' },
    take: 10,
  });
  for (const order of due) {
    const attempts = order.shippingAttempts + 1;
    const leased = await prisma.digitisationOrder.updateMany({
      where: { id: order.id, status: 'PAID', shippingAttempts: order.shippingAttempts },
      data: { shippingAttempts: attempts, shippingRetryAt: new Date(now.getTime() + 10 * 60_000) },
    });
    if (!leased.count) continue;
    try {
      const shipment = await bookInbound(prisma, order);
      await prisma.$transaction(async (tx: any) => {
        const moved = await tx.digitisationOrder.updateMany({
          where: { id: order.id, status: 'PAID' },
          data: { status: 'PICKUP_BOOKED', shippingRetryAt: null, shippingError: null },
        });
        if (!moved.count) return;
        const carrier = rateLabel(shipment.carrier, shipment.service);
        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            type: 'PICKUP_BOOKED',
            message: `${carrier} will collect your parcel on ${formatDay(order.pickupDate)}. Print your label and the packing slip from this page.${shipment.trackingCode ? ` Tracking number ${shipment.trackingCode}.` : ''}`,
            data: { shipmentId: shipment.id, trackingCode: shipment.trackingCode, confirmation: shipment.pickupConfirmation },
          },
        });
        await queueCustomerMail(tx, 'PICKUP_BOOKED', { ...order, status: 'PICKUP_BOOKED' }, {
          pickupDate: formatDay(order.pickupDate),
          carrier,
          trackingUrl: shipment.trackingUrl ?? `${getFrontendUrl()}/library/digitise/orders/${order.number}`,
        });
      });
      result.booked++;
    } catch (error: any) {
      const message = String(error?.message ?? error).slice(0, 500);
      const retryAt = nextRetryAt(attempts, now);
      logger.warn({ order: order.number, attempts, error: message }, 'Digitisation pickup booking failed');
      await prisma.$transaction(async (tx: any) => {
        await tx.digitisationOrder.update({ where: { id: order.id }, data: { shippingError: message, shippingRetryAt: retryAt } });
        if (attempts === 1 || !retryAt) {
          await tx.orderEvent.create({
            data: { orderId: order.id, type: 'SHIPPING_ERROR', customerVisible: false, message: `Pickup booking failed (attempt ${attempts}): ${message}`, data: { attempts } },
          });
        }
        if (!retryAt) {
          const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: 'PAID' }, data: { status: 'ON_HOLD' } });
          if (moved.count) {
            await tx.orderEvent.create({
              data: { orderId: order.id, type: 'ON_HOLD', message: 'We are arranging your pickup by hand and will contact you shortly.' },
            });
            await openSystemTicket(tx, order, `Pickup could not be booked for ${order.number}`, `The automatic label and pickup booking failed ${attempts} times.\n\nLast error: ${message}\n\nBook it by hand in EasyPost, or fix the cause and press "Book pickup again" on the order.`);
            result.onHold++;
          }
        }
      });
      result.failed++;
    }
  }
  return result;
}

let running = false;
export function kickShippingBookings(prisma: Db) {
  if (running) return;
  running = true;
  runShippingBookings(prisma)
    .then((result) => (result.booked || result.failed) && logger.info(result, 'digitisation shipping bookings'))
    .catch((error) => logger.error({ error }, 'digitisation shipping bookings failed'))
    .finally(() => {
      running = false;
    });
}

export function scheduleShippingBookings(prisma: Db): void {
  const timer = setInterval(() => kickShippingBookings(prisma), 2 * 60_000);
  timer.unref?.();
  setTimeout(() => kickShippingBookings(prisma), 30_000).unref?.();
}

// ── Return of the originals ────────────────────────────────────────────────
export const RETURN_READY_STATUSES = ['RECEIVED', 'IN_PROGRESS', 'QUALITY_CHECK', 'FILES_READY'];

export async function buyReturnLabel(prisma: Db, order: any, lab: any, actorId: string): Promise<any> {
  if ((order.deliveryMethod ?? 'COURIER_PICKUP') !== 'COURIER_PICKUP') throw new ShippingInputError('Drop-off orders get their return label on their route (lib/digitisationDropOff.ts).');
  if (order.originalsChoice !== 'RETURN') throw new ShippingInputError('The customer chose not to get the originals back.');
  if (!RETURN_READY_STATUSES.includes(order.status)) throw new ShippingInputError('The originals can be sent back once the parcel has arrived at the lab.');
  const existing = await prisma.digitisationShipment.findFirst({ where: { orderId: order.id, direction: 'RETURN', status: { not: 'CANCELLED' } } });
  if (existing) throw new ShippingInputError('A return label exists already.');

  const chosen = order.quote?.shipping?.return;
  const { client, mode } = await easypostFor(prisma);
  const presets = (Array.isArray(lab.parcelPresets) ? lab.parcelPresets : []) as ParcelPreset[];
  const itemCount = Number(order.quote?.itemCount ?? 1);
  const parcel = parcelFor(presets, itemCount) ?? parcelFor(presets, Math.min(itemCount, maxItemsPerParcel(presets)))!;
  const to: PostalAddress = order.returnAddress ?? order.pickupAddress;
  const media: MediaLine[] = (order.quote?.lines ?? []).map((line: any) => ({ sku: line.sku, quantity: line.quantity }));
  const declaredUsd = await toUsdCents(order.declaredValueCents, order.currency);
  const from = labEpAddress(lab);
  const shipment = await client.createShipment({
    from,
    to: toEpAddress(to),
    parcel: parcel.parcel,
    customs: customsFor({ fromCountry: from.country, toCountry: to.country, leg: 'RETURN', media, declaredValueUsdCents: declaredUsd, signer: lab.legalName || lab.name }),
    reference: order.number,
  });
  const allowed = (shipment.rates ?? []).filter((rate) => rateCents(rate) > 0 && rateAllowed(rate, lab.returnServices ?? []));
  const rate =
    (chosen && allowed.find((entry) => entry.carrier === chosen.carrier && entry.service === chosen.service)) ??
    allowed.sort((a, b) => rateCents(a) - rateCents(b))[0];
  if (!rate) throw new Error(`No courier offers the return to ${to.city}, ${to.country}: ${(shipment.messages ?? []).map((m) => m.message).join('; ') || 'no rates'}`);
  const insurance = order.insured ? insuranceUsd(declaredUsd) : null;
  const bought = await client.buyShipment(shipment.id, rate.id, insurance);
  const carrier = rateLabel(rate.carrier, rate.service);

  return prisma.$transaction(async (tx: any) => {
    const row = await tx.digitisationShipment.create({
      data: {
        orderId: order.id,
        direction: 'RETURN',
        mode,
        carrier: rate.carrier,
        service: rate.service,
        easypostShipmentId: shipment.id,
        status: 'LABEL_PURCHASED',
        ...labelFields(bought),
        insuredCents: insurance ? declaredUsd : null,
        events: [{ at: new Date().toISOString(), status: 'LABEL_PURCHASED', message: `Return label bought (${carrier})` }],
      },
    });
    const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: order.status }, data: { status: 'RETURN_SHIPPED' } });
    if (!moved.count) throw new ShippingInputError('The order changed meanwhile - please reload.');
    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        type: 'RETURN_SHIPPED',
        actorId,
        message: `Your originals are on their way back with ${carrier}.${row.trackingCode ? ` Tracking number ${row.trackingCode}.` : ''}`,
        data: { shipmentId: row.id, trackingCode: row.trackingCode },
      },
    });
    await queueCustomerMail(tx, 'RETURN_SHIPPED', { ...order, status: 'RETURN_SHIPPED' }, {
      carrier,
      trackingUrl: row.trackingUrl ?? `${getFrontendUrl()}/library/digitise/orders/${order.number}`,
    });
    return row;
  });
}

// ── Webhook ────────────────────────────────────────────────────────────────
// Secrets that may have signed the call: the stored ones (test and live)
// and the env fallback - so switching the mode never drops events.
async function webhookSecrets(prisma: Db): Promise<string[]> {
  const stored = await prisma.integrationCredential.findMany({ where: { provider: 'EASYPOST', webhookCiphertext: { not: null } } });
  const secrets = stored.map((row: any) => decryptSecret(row.webhookCiphertext));
  if (process.env.EASYPOST_WEBHOOK_SECRET?.trim()) secrets.push(process.env.EASYPOST_WEBHOOK_SECRET.trim());
  return secrets;
}

export class WebhookSignatureError extends Error {}

const ORDER_MESSAGES: Record<string, string> = {
  IN_TRANSIT: 'Your parcel is on its way to our studio.',
  RECEIVED: 'Your parcel was delivered to our studio. We will check it in shortly.',
  COMPLETED: 'Your originals were delivered back to you. Thank you for trusting us with your recordings!',
};

export async function handleEasyPostWebhook(prisma: Db, rawBody: Buffer, signature: string | undefined): Promise<'ok' | 'ignored'> {
  const secrets = await webhookSecrets(prisma);
  if (!secrets.length) throw new WebhookSignatureError('No EasyPost webhook secret is configured.');
  if (!secrets.some((secret) => verifyEasyPostSignature(rawBody, signature, secret))) throw new WebhookSignatureError('Invalid EasyPost signature.');

  const event = JSON.parse(rawBody.toString('utf8'));
  const tracker = event?.result;
  if (!String(event?.description ?? '').startsWith('tracker.') || tracker?.object !== 'Tracker') return 'ignored';

  const shipment = await prisma.digitisationShipment.findFirst({
    where: { provider: 'EASYPOST', OR: [tracker.shipment_id ? { easypostShipmentId: tracker.shipment_id } : undefined, tracker.tracking_code ? { trackingCode: tracker.tracking_code } : undefined].filter(Boolean) },
    include: { order: true },
  });
  if (!shipment) return 'ignored';

  // Before the first scan a drop-off label is just "label ready" (there is
  // no pickup booked).
  const mapped = shipmentStatusFor(String(tracker.status ?? '')) ?? shipment.status;
  const status = mapped === 'PICKUP_BOOKED' && shipment.routeId ? 'LABEL_PURCHASED' : mapped;
  const details: any[] = Array.isArray(tracker.tracking_details) ? tracker.tracking_details : [];
  const last = details[details.length - 1];
  const location = last?.tracking_location ? [last.tracking_location.city, last.tracking_location.country].filter(Boolean).join(', ') : null;
  const history: any[] = Array.isArray(shipment.events) ? shipment.events : [];
  const entry = { at: last?.datetime ?? new Date().toISOString(), status, message: last?.message ?? tracker.status_detail ?? status, location };
  const duplicate = history.some((old) => old.at === entry.at && old.status === entry.status && old.message === entry.message);
  const wasException = isException(shipment.status);

  await prisma.$transaction(async (tx: any) => {
    await tx.digitisationShipment.update({
      where: { id: shipment.id },
      data: {
        status,
        trackingCode: shipment.trackingCode ?? tracker.tracking_code ?? null,
        trackingUrl: tracker.public_url ?? shipment.trackingUrl,
        events: duplicate ? history : [...history, entry].slice(-50),
      },
    });
    const order = shipment.order;
    const next = orderStatusAfterTracking(shipment.direction as Leg, status, order.status);
    if (next) {
      const moved = await tx.digitisationOrder.updateMany({ where: { id: order.id, status: order.status }, data: { status: next } });
      if (moved.count) {
        await tx.orderEvent.create({ data: { orderId: order.id, type: next, message: ORDER_MESSAGES[next] ?? next, data: { trackingCode: tracker.tracking_code, carrierStatus: tracker.status } } });
      }
    }
    if (isException(status) && !wasException) {
      await tx.orderEvent.create({
        data: {
          orderId: order.id,
          type: 'DELIVERY_PROBLEM',
          message: 'The carrier reports a problem with the delivery. Our team is looking into it and will contact you.',
          data: { carrierStatus: tracker.status, detail: entry.message },
        },
      });
      await openSystemTicket(
        tx,
        order,
        `${shipment.direction === 'INBOUND' ? 'Inbound parcel' : 'Return parcel'} problem: ${SHIPMENT_STATUS_LABELS[status] ?? status}`,
        `The carrier reported "${tracker.status}" for ${rateLabel(shipment.carrier, shipment.service)} ${tracker.tracking_code ?? ''}.\n\nLast scan: ${entry.message}${location ? ` (${location})` : ''}\nTracking: ${tracker.public_url ?? '-'}`,
      );
    }
  });
  return 'ok';
}
