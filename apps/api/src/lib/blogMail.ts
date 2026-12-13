import { enqueueMail, recipientAddresses } from './mailOutbox.js';

// E-mails about the blog, queued in the mail outbox (kind BLOG):
//  - a new comment on your post, and a reply to your comment - only when
//    the comment is visible, never to the person who wrote it, and only
//    if UserProfile.blogCommentEmailEnabled is on;
//  - an admin removed your post or comment, with the reason (always sent:
//    it is about your own content, not a notification you can turn off).

type Tx = any;
type MailUser = { id: string; email: string | null; profile?: { displayName?: string | null; notificationEmail?: string | null; blogCommentEmailEnabled?: boolean | null } | null };

export const BLOG_MAIL_USER_SELECT = {
  id: true,
  email: true,
  profile: { select: { displayName: true, notificationEmail: true, blogCommentEmailEnabled: true } },
} as const;

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const oneLine = (value: string, max: number) => value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const nameOf = (user: MailUser | null | undefined) => user?.profile?.displayName?.trim() || 'Someone';

function layout(greeting: string, lines: string[], quote: string | null, button: { url: string; label: string }, footer: string): string {
  const quoted = quote
    ? `<blockquote style="margin:16px 0;padding:8px 12px;border-left:3px solid #c7d2fe;color:#374151;white-space:pre-wrap">${escapeHtml(quote.slice(0, 1500))}${quote.length > 1500 ? '…' : ''}</blockquote>`
    : '';
  return `<div style="font-family:sans-serif;font-size:15px;color:#1f2937;line-height:1.5;max-width:520px">
    <p>${escapeHtml(greeting)}</p>
    ${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n    ')}
    ${quoted}
    <p style="margin-top:20px"><a href="${escapeHtml(button.url)}" style="background:#4338ca;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">${escapeHtml(button.label)}</a></p>
    <p style="font-size:13px;color:#6b7280">${escapeHtml(footer)}</p>
    <p style="margin-top:24px;font-size:12px;color:#9ca3af">MyMusic.Coach</p>
  </div>`;
}

const SETTINGS_HINT = 'You get this because you wrote on the MyMusic.Coach blog. Turn these e-mails off in your profile (Profile > E-mails).';

// Who hears about a new visible comment: the post's author and, for a
// reply, the author of the comment replied to. Each person once; never
// the commenter; only with comment e-mails on.
export function commentMailRecipients(input: { commenterId: string; postAuthor: MailUser; parentAuthor?: MailUser | null }): Array<{ user: MailUser; reason: 'POST' | 'REPLY' }> {
  const out: Array<{ user: MailUser; reason: 'POST' | 'REPLY' }> = [];
  const seen = new Set<string>([input.commenterId]);
  const add = (user: MailUser | null | undefined, reason: 'POST' | 'REPLY') => {
    if (!user || seen.has(user.id)) return;
    seen.add(user.id);
    if (user.profile?.blogCommentEmailEnabled === false) return;
    out.push({ user, reason });
  };
  add(input.parentAuthor, 'REPLY');
  add(input.postAuthor, 'POST');
  return out;
}

export async function queueCommentMails(
  tx: Tx,
  input: { commenter: MailUser; postAuthor: MailUser; parentAuthor?: MailUser | null; postTitle: string; commentUrl: string; body: string },
): Promise<number> {
  const recipients = commentMailRecipients({ commenterId: input.commenter.id, postAuthor: input.postAuthor, parentAuthor: input.parentAuthor });
  const who = nameOf(input.commenter);
  const title = oneLine(input.postTitle, 120);
  for (const { user, reason } of recipients) {
    const addresses = recipientAddresses(user.email, user.profile?.notificationEmail);
    const subject = reason === 'REPLY' ? `${oneLine(who, 60)} replied to your comment on "${title}"` : `New comment on "${title}"`;
    const html = layout(
      `Hello ${nameOf(user) === 'Someone' ? 'there' : nameOf(user)},`,
      [reason === 'REPLY' ? `${who} replied to your comment on "${title}":` : `${who} commented on your post "${title}":`],
      input.body,
      { url: input.commentUrl, label: reason === 'REPLY' ? 'Read and reply' : 'Read the comment' },
      SETTINGS_HINT,
    );
    await enqueueMail(tx, { kind: 'BLOG', recipients: addresses, subject: subject.slice(0, 200), html });
  }
  return recipients.length;
}

export async function queueRemovalMail(
  tx: Tx,
  input: { author: MailUser; what: 'POST' | 'COMMENT'; postTitle: string; reason: string; url: string; body?: string | null },
): Promise<void> {
  const addresses = recipientAddresses(input.author.email, input.author.profile?.notificationEmail);
  const title = oneLine(input.postTitle, 120);
  const subject = input.what === 'POST' ? `Your post "${title}" was removed` : `Your comment on "${title}" was removed`;
  const html = layout(
    `Hello ${nameOf(input.author) === 'Someone' ? 'there' : nameOf(input.author)},`,
    [
      input.what === 'POST' ? `An admin removed your post "${title}" from the blog.` : `An admin removed your comment on "${title}".`,
      `Reason: ${oneLine(input.reason, 500)}`,
      'If you think this was a mistake, write to us through Support.',
    ],
    input.body ?? null,
    { url: input.url, label: input.what === 'POST' ? 'Open My posts' : 'Open the post' },
    'This is about your own content on the MyMusic.Coach blog.',
  );
  await enqueueMail(tx, { kind: 'BLOG', recipients: addresses, subject: subject.slice(0, 200), html });
}
