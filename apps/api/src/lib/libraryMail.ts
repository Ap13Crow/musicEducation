import { enqueueMail, recipientAddresses } from './mailOutbox.js';

// E-mails about a person's own recordings (outbox kind LIBRARY): the admin's
// decision on a request to publish, and the notice that a deleted recording
// can be restored until a date. Always sent - they are about the person's
// own recordings, not notifications to turn off.

type Tx = any;
export const LIBRARY_MAIL_USER_SELECT = { id: true, email: true, profile: { select: { displayName: true, notificationEmail: true } } } as const;
type MailUser = { email: string | null; profile?: { displayName?: string | null; notificationEmail?: string | null } | null } | null | undefined;

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// FRONTEND_URL, as everywhere else (resolvers/payments.ts getFrontendUrl).
const appUrl = () => (process.env.FRONTEND_URL || 'https://mymusic.coach').replace(/\/$/, '');
const subjectTitle = (title: string) => {
  const line = title.replace(/[\r\n]+/g, ' ').trim();
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
};

export function formatMailDate(date: Date): string {
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function layout(user: MailUser, lines: string[], quote: string | null, button: { url: string; label: string }): string {
  const name = user?.profile?.displayName?.trim();
  return `<div style="font-family:sans-serif;font-size:15px;color:#1f2937;line-height:1.5;max-width:520px">
    <p>${escapeHtml(name ? `Hello ${name},` : 'Hello,')}</p>
    ${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n    ')}
    ${quote ? `<blockquote style="margin:16px 0;padding:8px 12px;border-left:3px solid #c7d2fe;color:#374151;white-space:pre-wrap">${escapeHtml(quote.slice(0, 1500))}</blockquote>` : ''}
    <p style="margin-top:20px"><a href="${escapeHtml(button.url)}" style="background:#3452cc;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">${escapeHtml(button.label)}</a></p>
    <p style="margin-top:24px;font-size:12px;color:#9ca3af">MyMusic.Coach</p>
  </div>`;
}

// Where the owner manages their recordings: teachers and admins in their
// dashboard, everyone else (digitised records) in Library > My recordings.
export function myRecordingsUrl(role: string | null | undefined): string {
  return `${appUrl()}${role === 'TEACHER' || role === 'ADMIN' ? '/dashboard/teacher/recordings' : '/library?view=mine'}`;
}

export async function queueReleaseDecisionMail(
  tx: Tx,
  input: { user: MailUser; role?: string | null; itemId: string; title: string; approved: boolean; reason: string | null },
): Promise<void> {
  const recipients = recipientAddresses(input.user?.email, input.user?.profile?.notificationEmail);
  const html = input.approved
    ? layout(input.user, [`Your recording "${input.title}" is now published in the MyMusic.Coach Library.`], null, { url: `${appUrl()}/library/${input.itemId}`, label: 'Open it in the Library' })
    : layout(
      input.user,
      [`We could not publish your recording "${input.title}". It stays private in your account. The reason:`],
      input.reason,
      { url: myRecordingsUrl(input.role), label: 'My recordings' },
    );
  await enqueueMail(tx, {
    kind: 'LIBRARY',
    recipients,
    subject: input.approved ? `Published: ${subjectTitle(input.title)}` : `Not published: ${subjectTitle(input.title)}`,
    html,
  });
}

export async function queueDeletionMail(
  tx: Tx,
  input: { user: MailUser; role?: string | null; title: string; deleteAfter: Date; published: boolean },
): Promise<void> {
  const recipients = recipientAddresses(input.user?.email, input.user?.profile?.notificationEmail);
  const date = formatMailDate(input.deleteAfter);
  const lines = input.published
    ? [
      `You removed "${input.title}" from your account. On ${date} it leaves your account for good.`,
      'It stays in the public Library, because it was published there under the rights grant.',
      'Changed your mind? Restore it before that date.',
    ]
    : [
      `You deleted your recording "${input.title}". On ${date} it will be deleted for good, with its audio files.`,
      'Changed your mind? Restore it before that date.',
    ];
  await enqueueMail(tx, {
    kind: 'LIBRARY',
    recipients,
    subject: input.published ? `Removed from your account: ${subjectTitle(input.title)}` : `Deleted: ${subjectTitle(input.title)} (restorable until ${date})`,
    html: layout(input.user, lines, null, { url: myRecordingsUrl(input.role), label: 'Restore it' }),
  });
}

// A storage plan ended while the teacher stores more than the space left
// (lib/storageGrace.ts): reminder n of 3 (day 0, 5, 9).
export async function queueStorageGraceMail(
  tx: Tx,
  input: { user: MailUser; role?: string | null; overBytes: string; limit: string; deleteOn: Date; reminder: number; of: number },
): Promise<void> {
  const date = formatMailDate(input.deleteOn);
  const lines = [
    `Your storage plan has ended. Your private recordings now use ${input.overBytes} more than your ${input.limit} of space, so you can't upload new recordings for now.`,
    `On ${date} we will delete private recordings, newest first, until they fit into ${input.limit}.`,
    'Before then you can download all your private recordings as a .zip file, delete or publish some, or choose a storage plan again.',
  ];
  await enqueueMail(tx, {
    kind: 'LIBRARY',
    recipients: recipientAddresses(input.user?.email, input.user?.profile?.notificationEmail),
    subject: input.reminder >= input.of ? `Last reminder: private recordings will be deleted on ${date}` : `Your recording space: action needed by ${date}`,
    html: layout(input.user, lines, null, { url: myRecordingsUrl(input.role), label: 'Go to my recordings' }),
  });
}

// Day 10 of the grace period: what was deleted.
export async function queueStorageDeletedMail(tx: Tx, input: { user: MailUser; role?: string | null; titles: string[]; limit: string }): Promise<void> {
  const shown = input.titles.slice(0, 40);
  const quote = shown.join('\n') + (input.titles.length > shown.length ? `\n… and ${input.titles.length - shown.length} more` : '');
  await enqueueMail(tx, {
    kind: 'LIBRARY',
    recipients: recipientAddresses(input.user?.email, input.user?.profile?.notificationEmail),
    subject: `${input.titles.length} private recording${input.titles.length === 1 ? '' : 's'} deleted`,
    html: layout(
      input.user,
      [`The grace period after your storage plan ended is over. To bring your private recordings back to ${input.limit}, we deleted:`],
      quote,
      { url: myRecordingsUrl(input.role), label: 'Go to my recordings' },
    ),
  });
}
