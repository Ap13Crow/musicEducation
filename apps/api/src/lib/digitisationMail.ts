import { EMAIL_TEMPLATE_SETTING_PREFIX, renderEmailTemplate, resolveEmailTemplate, type EmailTemplateKind } from './digitisationEmailTemplates.js';
import { STATUS_LABELS, type OrderStatus } from './digitisationOrders.js';
import { merchantOf, paymentNote } from './digitisationMerchants.js';

// Customer e-mails of the digitisation service: the admin-edited subject
// and opening paragraph (Admin > Digitisation > E-mails), then the order
// summary and a link to the order page. Queued in the mail outbox.

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function formatCents(cents: number, currency: string): string {
  const locale = { USD: 'en-US', GBP: 'en-GB', CHF: 'de-CH', EUR: 'de-DE' }[currency] ?? 'en-US';
  return new Intl.NumberFormat(locale, { style: 'currency', currency, minimumFractionDigits: cents % 100 === 0 ? 0 : 2 }).format(cents / 100);
}

type MailOrder = {
  number: string;
  status: string;
  currency: string;
  totalCents: number;
  lines: Array<{ label: string; quantity: number; totalCents: number }>;
  // LLC (default) or APOLLON_CH - names the seller in the footer.
  merchant?: string | null;
};

type SettingsPrisma = { adminSetting: { findUnique(args: any): Promise<{ value: string } | null> } };

export async function digitisationOrderMail(
  prisma: SettingsPrisma,
  kind: EmailTemplateKind,
  order: MailOrder,
  values: Record<string, string | number | null | undefined>,
  frontendUrl: string,
): Promise<{ subject: string; html: string }> {
  const stored = await prisma.adminSetting.findUnique({ where: { key: `${EMAIL_TEMPLATE_SETTING_PREFIX}${kind}` } });
  const template = resolveEmailTemplate(kind, stored?.value);
  const orderUrl = `${frontendUrl}/library/digitise/orders/${order.number}`;
  const all = { orderNumber: order.number, orderUrl, total: formatCents(order.totalCents, order.currency), ...values };
  const subject = renderEmailTemplate(template.subject, all).replace(/[\r\n]+/g, ' ').slice(0, 200);
  const intro = escapeHtml(renderEmailTemplate(template.intro, all)).replace(/\n/g, '<br>');
  const rows = order.lines
    .map(
      (line) =>
        `<tr><td style="padding:2px 12px 2px 0">${line.quantity > 1 ? `${line.quantity} × ` : ''}${escapeHtml(line.label)}</td><td style="padding:2px 0;text-align:right">${escapeHtml(formatCents(line.totalCents, order.currency))}</td></tr>`,
    )
    .join('');
  const html = `<div style="font-family:sans-serif;font-size:15px;color:#1f2937;line-height:1.5;max-width:520px">
    <p>${intro}</p>
    <p style="margin:16px 0 4px;font-weight:600">Order ${escapeHtml(order.number)} - ${escapeHtml(STATUS_LABELS[order.status as OrderStatus] ?? order.status)}</p>
    <table style="font-size:14px;border-collapse:collapse;width:100%">${rows}
      <tr><td style="padding:6px 12px 0 0;border-top:1px solid #e5e7eb;font-weight:600">Total</td><td style="padding:6px 0 0;border-top:1px solid #e5e7eb;text-align:right;font-weight:600">${escapeHtml(formatCents(order.totalCents, order.currency))}</td></tr>
    </table>
    <p style="margin-top:20px"><a href="${escapeHtml(orderUrl)}" style="background:#4338ca;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">View your order</a></p>
    <p style="margin-top:24px;font-size:12px;color:#9ca3af">mymusic.coach - ${escapeHtml(merchantOf(order.merchant).sellerLine)}${paymentNote(merchantOf(order.merchant)) ? `<br>${escapeHtml(paymentNote(merchantOf(order.merchant))!)}` : ''}</p>
  </div>`;
  return { subject, html };
}
