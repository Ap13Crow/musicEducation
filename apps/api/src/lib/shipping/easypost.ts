import { createHmac, timingSafeEqual } from 'node:crypto';

// A small EasyPost REST client (https://docs.easypost.com), with fetch
// injectable for tests. Only what the digitisation service needs:
// shipments with rates, buying a label (with insurance), re-rating,
// pickups, and the webhook signature check.

export class EasyPostError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
  }
}

export type EpAddress = {
  name: string;
  company?: string | null;
  street1: string;
  street2?: string | null;
  city: string;
  state?: string | null;
  zip: string;
  country: string;
  phone: string;
  email?: string | null;
};

export type EpParcel = { length: number; width: number; height: number; weight: number }; // inches, ounces

export type EpCustomsItem = { description: string; quantity: number; value: number; weight: number; hs_tariff_number: string; origin_country: string; code?: string };
export type EpCustomsInfo = {
  contents_type: string;
  contents_explanation?: string;
  customs_certify: boolean;
  customs_signer: string;
  eel_pfc?: string;
  non_delivery_option: 'return' | 'abandon';
  restriction_type: 'none';
  customs_items: EpCustomsItem[];
};

export type EpRate = { id: string; carrier: string; service: string; rate: string; currency: string; delivery_days: number | null; carrier_account_id?: string | null };
// Customs paperwork EasyPost generates with an international label
// (commercial_invoice, cn22/cn23...).
export type EpForm = { id?: string; form_type: string; form_url: string };
export type EpMessage = { carrier?: string; type?: string; message: string };
export type EpShipment = {
  id: string;
  mode: string;
  rates: EpRate[];
  messages: EpMessage[];
  selected_rate: EpRate | null;
  tracking_code: string | null;
  postage_label: { label_url: string; label_pdf_url?: string | null } | null;
  tracker: { id: string; public_url: string } | null;
  insurance: string | null;
  forms?: EpForm[];
  from_address?: { verifications?: EpVerifications };
  to_address?: { verifications?: EpVerifications };
};
export type EpVerifications = { delivery?: { success: boolean; errors?: Array<{ message: string }> } };
export type EpPickupRate = { id: string; carrier: string; service: string; rate: string; currency: string };
export type EpPickup = { id: string; status: string; confirmation: string | null; pickup_rates: EpPickupRate[]; messages: EpMessage[] };

const BASE = 'https://api.easypost.com/v2';

export class EasyPostClient {
  constructor(private readonly apiKey: string, private readonly fetchImpl: typeof fetch = fetch) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await this.fetchImpl(`${BASE}${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${this.apiKey}:`).toString('base64')}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!response.ok) {
      const error = json?.error;
      const details = Array.isArray(error?.errors) && error.errors.length
        ? `: ${error.errors.map((entry: any) => entry?.message ?? entry?.field ?? JSON.stringify(entry)).join('; ')}`
        : '';
      throw new EasyPostError(`${error?.message ?? `EasyPost HTTP ${response.status}`}${details}`, response.status, error?.code ?? null);
    }
    return json as T;
  }

  // verifyFrom / verifyTo: ask EasyPost to check the address is deliverable
  // (the result comes back in from_address/to_address.verifications).
  // options: extra shipment options of a route (incoterm, duty payment...);
  // labels are always PDF.
  createShipment(input: { from: EpAddress; to: EpAddress; parcel: EpParcel; customs?: EpCustomsInfo | null; reference?: string; carrierAccounts?: string[]; verifyFrom?: boolean; verifyTo?: boolean; options?: Record<string, unknown> }) {
    return this.call<EpShipment>('POST', '/shipments', {
      shipment: {
        from_address: input.verifyFrom ? { ...input.from, verify: ['delivery'] } : input.from,
        to_address: input.verifyTo ? { ...input.to, verify: ['delivery'] } : input.to,
        parcel: input.parcel,
        customs_info: input.customs ?? undefined,
        reference: input.reference,
        carrier_accounts: input.carrierAccounts?.length ? input.carrierAccounts : undefined,
        options: { label_size: '4x6', ...(input.options ?? {}), label_format: 'PDF' },
      },
    });
  }

  getShipment(id: string) {
    return this.call<EpShipment>('GET', `/shipments/${encodeURIComponent(id)}`);
  }

  rerateShipment(id: string) {
    return this.call<{ rates: EpRate[] }>('POST', `/shipments/${encodeURIComponent(id)}/rerate`);
  }

  // insurance: USD amount as a string ("125.00"), or omitted.
  buyShipment(id: string, rateId: string, insurance?: string | null) {
    return this.call<EpShipment>('POST', `/shipments/${encodeURIComponent(id)}/buy`, { rate: { id: rateId }, ...(insurance ? { insurance } : {}) });
  }

  createPickup(input: { shipmentId: string; address: EpAddress; minDatetime: string; maxDatetime: string; instructions: string; reference: string }) {
    return this.call<EpPickup>('POST', '/pickups', {
      pickup: {
        shipment: { id: input.shipmentId },
        address: input.address,
        min_datetime: input.minDatetime,
        max_datetime: input.maxDatetime,
        instructions: input.instructions,
        reference: input.reference,
        is_account_address: false,
      },
    });
  }

  buyPickup(id: string, carrier: string, service: string) {
    return this.call<EpPickup>('POST', `/pickups/${encodeURIComponent(id)}/buy`, { carrier, service });
  }

  listWebhooks() {
    return this.call<{ webhooks: Array<{ id: string; url: string; mode: string; disabled_at: string | null }> }>('GET', '/webhooks');
  }

  createWebhook(url: string, secret: string) {
    return this.call<{ id: string; url: string; mode: string }>('POST', '/webhooks', { webhook: { url, webhook_secret: secret } });
  }
}

// EasyPost signs each webhook body with HMAC-SHA256 under the webhook
// secret (NFKD-normalised), sent as "X-Hmac-Signature: hmac-sha256-hex=<hex>".
export function verifyEasyPostSignature(rawBody: Buffer | string, header: string | undefined | null, secret: string): boolean {
  if (!header || !secret) return false;
  const expected = `hmac-sha256-hex=${createHmac('sha256', secret.normalize('NFKD')).update(rawBody).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header).trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

export function signEasyPostBody(rawBody: Buffer | string, secret: string): string {
  return `hmac-sha256-hex=${createHmac('sha256', secret.normalize('NFKD')).update(rawBody).digest('hex')}`;
}
