// The editable part of the digitisation service's e-mails: subject and
// opening paragraph per notification, stored in AdminSetting
// "digitisation.emailTemplate.<KIND>" as JSON { subject, intro }. The
// order details, links and footer around them stay in code (lib/emails.ts).
// Placeholders are written {{name}}; only the ones listed per kind may be
// used, which is checked before an admin's edit is saved.

export const EMAIL_TEMPLATE_SETTING_PREFIX = 'digitisation.emailTemplate.';

const COMMON = ['name', 'orderNumber', 'orderUrl'];

export const EMAIL_TEMPLATES = [
  {
    kind: 'ORDER_CONFIRMED',
    label: 'Order confirmed (after payment)',
    placeholders: [...COMMON, 'total'],
    subject: 'Your digitisation order {{orderNumber}} is confirmed',
    intro: 'Hello {{name}}, thank you for trusting us with your recordings. We have received your payment of {{total}}. Your prepaid shipping label follows in a separate e-mail.',
  },
  {
    kind: 'PICKUP_BOOKED',
    label: 'Pickup booked (orders from before drop-off shipping)',
    placeholders: [...COMMON, 'pickupDate', 'carrier', 'trackingUrl'],
    subject: 'Pickup booked for {{pickupDate}} - order {{orderNumber}}',
    intro: 'Hello {{name}}, {{carrier}} will collect your parcel on {{pickupDate}}. Please print your shipping label and our packing slip from your order page: put the slip in the box and stick the label on the outside. Tracking: {{trackingUrl}}',
  },
  {
    kind: 'PILOT_ORDER_CONFIRMED',
    label: 'Order confirmed - ACS channel (after payment)',
    placeholders: [...COMMON, 'total'],
    subject: 'Your digitisation order {{orderNumber}} is confirmed',
    intro: 'Hello {{name}}, thank you for trusting us with your recordings. We have received your payment of {{total}}. Your prepaid shipping label follows in a separate e-mail.',
  },
  {
    kind: 'OWN_CARRIER_CONFIRMED',
    label: 'Order confirmed - you ship with your own carrier (after payment)',
    placeholders: [...COMMON, 'total', 'labAddress'],
    subject: 'Your digitisation order {{orderNumber}} is confirmed - please send your parcel',
    intro: 'Hello {{name}}, thank you for trusting us with your recordings. We have received your payment of {{total}}. Please send your parcel with the carrier of your choice to:\n{{labAddress}}\nPrint the packing slip from your order page and put it in the box. If you like, add the carrier and tracking number on your order page so we know it is on its way. Parcels from abroad must be sent with all duties and taxes paid by you.',
  },
  {
    kind: 'RETURN_LABEL_NEEDED',
    label: 'Return label needed (originals back with your own carrier)',
    placeholders: [...COMMON],
    subject: 'Your return label, please - order {{orderNumber}}',
    intro: 'Hello {{name}}, your recordings are ready. To send your originals back with your own carrier, please upload your prepaid return label on your order page. We pack the box and hand it to your carrier as soon as the label is there.',
  },
  {
    kind: 'LABEL_READY',
    label: 'Prepaid label ready (drop-off)',
    placeholders: [...COMMON, 'carrier', 'trackingUrl', 'dropOffUrl'],
    subject: 'Your prepaid shipping label - order {{orderNumber}}',
    intro: 'Hello {{name}}, your prepaid {{carrier}} label is ready. Print it, our packing slip and any customs documents from your order page, put the slip in the box, stick the label on the outside and hand the parcel in at a drop-off point: {{dropOffUrl}} Tracking: {{trackingUrl}}',
  },
  {
    kind: 'PARCEL_RECEIVED',
    label: 'Parcel received at the lab',
    placeholders: [...COMMON, 'itemCount'],
    subject: 'Your recordings have arrived - order {{orderNumber}}',
    intro: 'Hello {{name}}, your parcel arrived safely in our studio. We counted {{itemCount}} items and will start the transfers shortly.',
  },
  {
    kind: 'FILES_READY',
    label: 'Recordings ready in the Library',
    placeholders: [...COMMON, 'libraryUrl'],
    subject: 'Your digitised recordings are ready - order {{orderNumber}}',
    intro: 'Hello {{name}}, your recordings are ready. Listen to them and download them privately in your Library.',
  },
  {
    kind: 'RETURN_SHIPPED',
    label: 'Originals sent back',
    placeholders: [...COMMON, 'carrier', 'trackingUrl'],
    subject: 'Your originals are on their way back - order {{orderNumber}}',
    intro: 'Hello {{name}}, we have handed your originals to {{carrier}}. You can follow the parcel here: {{trackingUrl}}',
  },
  {
    kind: 'ORIGINALS_DONATED',
    label: 'Originals passed on / recycled',
    placeholders: [...COMMON, 'decision'],
    subject: 'What happened to your originals - order {{orderNumber}}',
    intro: 'Hello {{name}}, as you asked, your originals have been {{decision}}. Thank you for giving them a second life.',
  },
  {
    kind: 'ORDER_CANCELLED',
    label: 'Order cancelled / refunded',
    placeholders: [...COMMON, 'total'],
    subject: 'Your digitisation order {{orderNumber}} is cancelled',
    intro: 'Hello {{name}}, your order {{orderNumber}} has been cancelled. If you had paid, the full amount of {{total}} is refunded to your card within a few days.',
  },
  {
    kind: 'TICKET_UPDATE',
    label: 'Support request updated',
    placeholders: ['name', 'ticketNumber', 'ticketUrl', 'status'],
    subject: 'Update on your request {{ticketNumber}}',
    intro: 'Hello {{name}}, there is news on your request {{ticketNumber}} (status: {{status}}). Please read and reply on the site.',
  },
] as const;

export type EmailTemplateKind = (typeof EMAIL_TEMPLATES)[number]['kind'];

export class EmailTemplateError extends Error {}

export function templateDefinition(kind: string) {
  return EMAIL_TEMPLATES.find((entry) => entry.kind === kind) ?? null;
}

export function placeholdersIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{\s*([a-zA-Z]+)\s*\}\}/g)].map((match) => match[1]))];
}

export function validateEmailTemplate(kind: string, subject: unknown, intro: unknown): { subject: string; intro: string } {
  const definition = templateDefinition(kind);
  if (!definition) throw new EmailTemplateError(`Unknown e-mail: ${kind}.`);
  const cleanSubject = String(subject ?? '').replace(/\s+/g, ' ').trim();
  const cleanIntro = String(intro ?? '').trim();
  if (!cleanSubject) throw new EmailTemplateError('The subject cannot be empty.');
  if (cleanSubject.length > 200) throw new EmailTemplateError('The subject is too long (at most 200 characters).');
  if (!cleanIntro) throw new EmailTemplateError('The text cannot be empty.');
  if (cleanIntro.length > 2000) throw new EmailTemplateError('The text is too long (at most 2000 characters).');
  const allowed = new Set<string>(definition.placeholders);
  const unknown = placeholdersIn(`${cleanSubject}\n${cleanIntro}`).filter((name) => !allowed.has(name));
  if (unknown.length) {
    throw new EmailTemplateError(`Unknown placeholder ${unknown.map((name) => `{{${name}}}`).join(', ')}. Allowed: ${[...allowed].map((name) => `{{${name}}}`).join(', ')}.`);
  }
  if (/\{\{(?![^{}]*\}\})|(?<!\{\{[^{}]*)\}\}/.test(`${cleanSubject}\n${cleanIntro}`)) {
    throw new EmailTemplateError('A placeholder is not closed - write it as {{name}}.');
  }
  return { subject: cleanSubject, intro: cleanIntro };
}

// The stored template, or the default if none (or a broken one) is stored.
export function resolveEmailTemplate(kind: EmailTemplateKind, stored: string | null | undefined): { subject: string; intro: string; isDefault: boolean } {
  const definition = templateDefinition(kind)!;
  if (stored) {
    try {
      const parsed = JSON.parse(stored);
      return { ...validateEmailTemplate(kind, parsed.subject, parsed.intro), isDefault: false };
    } catch {
      // fall through to the default
    }
  }
  return { subject: definition.subject, intro: definition.intro, isDefault: true };
}

export function renderEmailTemplate(text: string, values: Record<string, string | number | null | undefined>): string {
  return text.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (_, name: string) => String(values[name] ?? ''));
}
