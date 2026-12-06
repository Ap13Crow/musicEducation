import { EMAIL_TEMPLATE_SETTING_PREFIX, renderEmailTemplate, resolveEmailTemplate } from './digitisationEmailTemplates.js';
import { enqueueMail, isValidEmail, recipientAddresses } from './mailOutbox.js';
import { STATUS_LABELS, guestTicketKey, type TicketStatus } from './supportTickets.js';

// E-mails about support tickets, queued in the mail outbox:
//  - the customer: request received, new reply, status change (subject and
//    opening from Admin > Digitisation > E-mails "Support request updated"),
//    with a link back to the ticket (guests: a signed link);
//  - staff: new request, customer reply, overdue first response. Sent to
//    AdminSetting support.staffEmail, or to every admin if it is not set.

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const STAFF_EMAIL_SETTING = 'support.staffEmail';

type Tx = any;
type MailTicket = {
  id: string;
  number: string;
  subject: string;
  status: string;
  userId: string | null;
  guestEmail: string | null;
  guestName: string | null;
  user?: { email: string | null; profile?: { displayName?: string | null; notificationEmail?: string | null } | null } | null;
};

export function ticketUrl(ticket: { id: string; number: string; userId: string | null }, frontendUrl: string): string {
  const base = `${frontendUrl}/support/${ticket.number}`;
  return ticket.userId ? base : `${base}?key=${guestTicketKey(ticket.id)}`;
}

export async function queueCustomerTicketMail(
  tx: Tx,
  ticket: MailTicket,
  frontendUrl: string,
  options: { message?: string | null; note?: string | null } = {},
): Promise<void> {
  const recipients = ticket.userId ? recipientAddresses(ticket.user?.email, ticket.user?.profile?.notificationEmail) : isValidEmail(ticket.guestEmail) ? [ticket.guestEmail!.trim().toLowerCase()] : [];
  if (!recipients.length) return;
  const stored = await tx.adminSetting.findUnique({ where: { key: `${EMAIL_TEMPLATE_SETTING_PREFIX}TICKET_UPDATE` } });
  const template = resolveEmailTemplate('TICKET_UPDATE', stored?.value);
  const url = ticketUrl(ticket, frontendUrl);
  const name = ticket.user?.profile?.displayName || ticket.guestName || ticket.user?.email?.split('@')[0] || ticket.guestEmail?.split('@')[0] || 'there';
  const values = { name, ticketNumber: ticket.number, ticketUrl: url, status: STATUS_LABELS[ticket.status as TicketStatus] ?? ticket.status };
  const subject = renderEmailTemplate(template.subject, values).replace(/[\r\n]+/g, ' ').slice(0, 200);
  const quote = options.message
    ? `<blockquote style="margin:16px 0;padding:8px 12px;border-left:3px solid #c7d2fe;color:#374151;white-space:pre-wrap">${escapeHtml(options.message.slice(0, 2000))}${options.message.length > 2000 ? '…' : ''}</blockquote>`
    : '';
  const html = `<div style="font-family:sans-serif;font-size:15px;color:#1f2937;line-height:1.5;max-width:520px">
    <p>${escapeHtml(renderEmailTemplate(template.intro, values)).replace(/\n/g, '<br>')}</p>
    ${options.note ? `<p>${escapeHtml(options.note)}</p>` : ''}
    ${quote}
    <p style="margin-top:20px"><a href="${escapeHtml(url)}" style="background:#4338ca;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Open your request</a></p>
    <p style="font-size:13px;color:#6b7280">Please reply on the site, not to this e-mail, so nothing gets lost.</p>
    <p style="margin-top:24px;font-size:12px;color:#9ca3af">mymusic.coach - a brand of Bruneau Music &amp; Media Group LLC (Texas, US)</p>
  </div>`;
  await enqueueMail(tx, { kind: 'SUPPORT', recipients, subject, html });
}

export async function staffRecipients(tx: Tx): Promise<string[]> {
  const setting = await tx.adminSetting.findUnique({ where: { key: STAFF_EMAIL_SETTING } });
  const configured = String(setting?.value ?? '')
    .split(/[,\s]+/)
    .filter((address) => isValidEmail(address));
  if (configured.length) return [...new Set(configured.map((address) => address.toLowerCase()))];
  const admins = await tx.user.findMany({ where: { role: 'ADMIN' }, select: { email: true } });
  return [...new Set(admins.map((admin: any) => admin.email).filter((address: any) => isValidEmail(address)).map((address: string) => address.toLowerCase()))] as string[];
}

export async function queueStaffTicketMail(tx: Tx, ticket: { number: string; subject: string; type: string; priority: string }, headline: string, frontendUrl: string, body?: string | null): Promise<void> {
  const recipients = await staffRecipients(tx);
  if (!recipients.length) return;
  const url = `${frontendUrl}/admin?tab=support&ticket=${encodeURIComponent(ticket.number)}`;
  const html = `<div style="font-family:sans-serif;font-size:15px;color:#1f2937;line-height:1.5;max-width:560px">
    <p><strong>${escapeHtml(headline)}</strong></p>
    <p>${escapeHtml(ticket.number)} · ${escapeHtml(ticket.type)} · priority ${escapeHtml(ticket.priority)}<br>${escapeHtml(ticket.subject)}</p>
    ${body ? `<blockquote style="margin:12px 0;padding:8px 12px;border-left:3px solid #e5e7eb;white-space:pre-wrap">${escapeHtml(body.slice(0, 1500))}</blockquote>` : ''}
    <p><a href="${escapeHtml(url)}">Open in the support queue</a></p>
  </div>`;
  await enqueueMail(tx, { kind: 'SUPPORT', recipients, subject: `[Support] ${headline} - ${ticket.number}`.slice(0, 200), html });
}
