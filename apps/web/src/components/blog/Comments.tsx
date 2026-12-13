'use client';

import { useEffect, useMemo, useState } from 'react';
import { signIn, useSession } from 'next-auth/react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { Flag, MessageCircle, Pencil, Reply, Trash2 } from 'lucide-react';
import { AuthorAvatar } from '@/components/blog/AuthorAvatar';
import { BLOG_AUTHOR_FIELDS, formatBlogDate } from '@/lib/blog';

// Comments under a blog post (docs/plans/blog.md, slice 2): everyone reads,
// every signed-in user writes and replies (one level deep). Each comment is
// checked before it appears; held ones are shown only to their writer with
// the reason. Three reports hide a comment until an admin decides.

const COMMENT_FIELDS = `
  id postId parentId body status createdAt editedAt isMine byPostAuthor reportedByMe heldReasons removedReason
  author { ${BLOG_AUTHOR_FIELDS} }
`;
export const BLOG_COMMENTS = gql`
  query BlogComments($postId: ID!) {
    blogComments(postId: $postId) { ${COMMENT_FIELDS} replies { ${COMMENT_FIELDS} } }
    blogCommentAccess { canComment reason }
  }
`;
const ADD = gql`mutation AddBlogComment($postId: ID!, $parentId: ID, $body: String!) { addBlogComment(postId: $postId, parentId: $parentId, body: $body) { outcome messages comment { id } } }`;
const EDIT = gql`mutation EditBlogComment($id: ID!, $body: String!) { editBlogComment(id: $id, body: $body) { outcome messages comment { id } } }`;
const DELETE = gql`mutation DeleteBlogComment($id: ID!) { deleteBlogComment(id: $id) }`;
const REPORT = gql`mutation ReportBlogComment($id: ID!, $reason: BlogCommentReportReason!) { reportBlogComment(id: $id, reason: $reason) }`;

export const COMMENT_MAX = 2000;
const REPORT_REASONS = [
  { id: 'HATE', label: 'Hate or discrimination' },
  { id: 'HARASSMENT', label: 'Insult or harassment' },
  { id: 'SPAM', label: 'Spam or advertising' },
  { id: 'OFF_TOPIC', label: 'Off topic' },
  { id: 'OTHER', label: 'Something else' },
];

type Comment = {
  id: string; postId: string; parentId: string | null; body: string; status: string; createdAt: string; editedAt: string | null;
  isMine: boolean; byPostAuthor: boolean; reportedByMe: boolean; heldReasons: string[]; removedReason: string | null;
  author: { id: string; displayName: string; imageUrl: string | null; isTeacher: boolean; teacherProfileId: string | null; headline: string | null };
  replies?: Comment[];
};
type Notice = { ok: boolean; text: string };

const errorText = (error: any, fallback: string) => error?.graphQLErrors?.[0]?.message ?? error?.message ?? fallback;

export function resultNotice(result: { outcome: string; messages: string[] }): Notice {
  if (result.outcome === 'VISIBLE') return { ok: true, text: 'Your comment is live.' };
  if (result.outcome === 'HELD') return { ok: false, text: `Saved - an admin checks it before others see it. ${result.messages.join(' ')}` };
  return { ok: false, text: `Not posted: ${result.messages.join(' ')}` };
}

// Plain text with line breaks; http(s) links become links (nofollow ugc).
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/g;
export function CommentText({ text }: { text: string }) {
  const parts: Array<string | { url: string }> = [];
  let last = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    if (match.index! > last) parts.push(text.slice(last, match.index));
    parts.push({ url: match[0] });
    last = match.index! + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return (
    <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-gray-800">
      {parts.map((part, index) => (typeof part === 'string' ? part : (
        <a key={index} href={part.url} rel="nofollow ugc noopener noreferrer" target="_blank" className="text-primary-700 underline">{part.url}</a>
      )))}
    </p>
  );
}

function CommentForm({ initial = '', submitLabel, busy, onSubmit, onCancel, autoFocus, placeholder }: {
  initial?: string; submitLabel: string; busy: boolean; onSubmit: (body: string) => Promise<boolean>; onCancel?: () => void; autoFocus?: boolean; placeholder: string;
}) {
  const [body, setBody] = useState(initial);
  return (
    <form
      className="space-y-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (await onSubmit(body)) setBody('');
      }}
    >
      <textarea
        value={body}
        onChange={(event) => setBody(event.target.value)}
        maxLength={COMMENT_MAX}
        rows={3}
        placeholder={placeholder}
        aria-label={placeholder}
        autoFocus={autoFocus}
        className="input w-full resize-y"
        data-testid="comment-input"
      />
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className="btn-primary text-sm" disabled={busy || !body.trim()} data-testid="comment-submit">{busy ? 'Sending…' : submitLabel}</button>
        {onCancel && <button type="button" className="btn-secondary text-sm" onClick={onCancel}>Cancel</button>}
        <span className="ml-auto text-xs text-muted">{body.length > COMMENT_MAX - 200 ? `${body.length} / ${COMMENT_MAX}` : 'Be kind. Comments are checked before they appear.'}</span>
      </div>
    </form>
  );
}

function CommentItem({ comment, canComment, signedIn, onReply, refresh, setNotice }: {
  comment: Comment; canComment: boolean; signedIn: boolean; onReply?: () => void; refresh: () => Promise<unknown>; setNotice: (notice: Notice | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [edit, { loading: saving }] = useMutation(EDIT);
  const [remove] = useMutation(DELETE);
  const [report] = useMutation(REPORT);
  const gone = comment.status === 'REMOVED' || comment.status === 'DELETED';

  if (gone && !comment.isMine) {
    return (
      <div id={`comment-${comment.id}`} className="scroll-mt-24 py-2 pl-12 text-sm italic text-muted">
        {comment.status === 'REMOVED' ? 'This comment was removed by an admin.' : 'This comment was deleted.'}
      </div>
    );
  }

  return (
    <div id={`comment-${comment.id}`} className="flex scroll-mt-24 gap-3" data-testid="comment">
      <AuthorAvatar author={comment.author} size={36} />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 text-sm">
          <span className="font-semibold text-ink">{comment.author.displayName}</span>
          {comment.byPostAuthor && <span className="rounded bg-primary-50 px-1.5 py-0.5 text-xs font-medium text-primary-700">Author</span>}
          {!comment.byPostAuthor && comment.author.isTeacher && <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600">Teacher</span>}
          <span className="text-xs text-muted">{formatBlogDate(comment.createdAt)}{comment.editedAt ? ' · edited' : ''}</span>
        </p>
        {comment.status === 'HELD' && (
          <p className="mt-1 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-900" data-testid="comment-held">
            Only you see this until an admin checks it. {comment.heldReasons.join(' ')}
          </p>
        )}
        {comment.status === 'REMOVED' && (
          <p className="mt-1 rounded-md bg-red-50 px-2 py-1 text-xs text-red-800">Removed by an admin: {comment.removedReason}</p>
        )}
        {editing ? (
          <div className="mt-2">
            <CommentForm
              initial={comment.body}
              submitLabel="Save"
              busy={saving}
              autoFocus
              placeholder="Edit your comment"
              onCancel={() => setEditing(false)}
              onSubmit={async (body) => {
                try {
                  const { data } = await edit({ variables: { id: comment.id, body } });
                  setNotice(resultNotice(data.editBlogComment));
                  if (data.editBlogComment.outcome !== 'BLOCKED') setEditing(false);
                  await refresh();
                  return false;
                } catch (error) {
                  setNotice({ ok: false, text: errorText(error, 'Your change could not be saved.') });
                  return false;
                }
              }}
            />
          </div>
        ) : (
          <div className="mt-1"><CommentText text={comment.body} /></div>
        )}
        {!editing && !gone && (
          <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-gray-500">
            {onReply && canComment && comment.status === 'VISIBLE' && (
              <button type="button" onClick={onReply} className="inline-flex items-center gap-1 hover:text-ink" data-testid="comment-reply"><Reply className="h-3.5 w-3.5" /> Reply</button>
            )}
            {comment.isMine && (
              <>
                <button type="button" onClick={() => setEditing(true)} className="inline-flex items-center gap-1 hover:text-ink"><Pencil className="h-3.5 w-3.5" /> Edit</button>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:text-red-700"
                  onClick={async () => {
                    if (!window.confirm('Delete your comment?')) return;
                    try {
                      await remove({ variables: { id: comment.id } });
                      setNotice({ ok: true, text: 'Your comment was deleted.' });
                      await refresh();
                    } catch (error) {
                      setNotice({ ok: false, text: errorText(error, 'It could not be deleted.') });
                    }
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </button>
              </>
            )}
            {!comment.isMine && signedIn && comment.status === 'VISIBLE' && (
              comment.reportedByMe ? (
                <span className="inline-flex items-center gap-1 text-muted"><Flag className="h-3.5 w-3.5" /> Reported</span>
              ) : reporting ? (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <span>Why?</span>
                  {REPORT_REASONS.map((reason) => (
                    <button
                      key={reason.id}
                      type="button"
                      className="rounded-full border border-gray-200 px-2 py-0.5 hover:border-red-300 hover:text-red-700"
                      onClick={async () => {
                        try {
                          await report({ variables: { id: comment.id, reason: reason.id } });
                          setReporting(false);
                          setNotice({ ok: true, text: 'Thank you - an admin will look at it.' });
                          await refresh();
                        } catch (error) {
                          setNotice({ ok: false, text: errorText(error, 'The report could not be sent.') });
                        }
                      }}
                    >
                      {reason.label}
                    </button>
                  ))}
                  <button type="button" className="text-muted hover:text-ink" onClick={() => setReporting(false)}>Cancel</button>
                </span>
              ) : (
                <button type="button" onClick={() => setReporting(true)} className="inline-flex items-center gap-1 hover:text-red-700" data-testid="comment-report"><Flag className="h-3.5 w-3.5" /> Report</button>
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function Comments({ postId, initialCount }: { postId: string; initialCount: number }) {
  const { status: sessionStatus } = useSession();
  const signedIn = sessionStatus === 'authenticated';
  const { data, loading, refetch } = useQuery(BLOG_COMMENTS, { variables: { postId }, fetchPolicy: 'cache-and-network' });
  const [add, { loading: adding }] = useMutation(ADD);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const comments: Comment[] = data?.blogComments ?? [];
  const access = data?.blogCommentAccess ?? { canComment: false, reason: 'SIGN_IN' };
  const count = useMemo(
    () => (data ? comments.reduce((sum, comment) => sum + (comment.status === 'VISIBLE' ? 1 : 0) + (comment.replies ?? []).filter((reply) => reply.status === 'VISIBLE').length, 0) : initialCount),
    [comments, data, initialCount],
  );

  // Opened from an e-mail link (#comment-…): scroll there once loaded.
  useEffect(() => {
    if (!data || typeof window === 'undefined' || !window.location.hash.startsWith('#comment-')) return;
    document.getElementById(window.location.hash.slice(1))?.scrollIntoView({ block: 'center' });
  }, [data]);

  async function submit(body: string, parentId: string | null): Promise<boolean> {
    setNotice(null);
    try {
      const { data: result } = await add({ variables: { postId, parentId, body } });
      const outcome = result.addBlogComment;
      setNotice(resultNotice(outcome));
      if (outcome.outcome === 'BLOCKED') return false;
      setReplyTo(null);
      await refetch();
      return true;
    } catch (error) {
      setNotice({ ok: false, text: errorText(error, 'Your comment could not be posted.') });
      return false;
    }
  }

  return (
    <section id="comments" className="mt-12 scroll-mt-24 border-t border-gray-100 pt-8" aria-labelledby="comments-heading" data-testid="blog-comments">
      <h2 id="comments-heading" className="flex items-center gap-2 text-xl font-semibold text-ink">
        <MessageCircle className="h-5 w-5" /> Comments{count > 0 ? ` (${count})` : ''}
      </h2>

      <div className="mt-4">
        {access.canComment ? (
          <CommentForm submitLabel="Comment" busy={adding && !replyTo} placeholder="Write a comment" onSubmit={(body) => submit(body, null)} />
        ) : access.reason === 'BLOCKED' ? (
          <p className="rounded-lg bg-gray-50 px-4 py-3 text-sm text-gray-600">You cannot comment on the blog. If you think this is a mistake, write to Support.</p>
        ) : (
          <div className="flex flex-wrap items-center gap-3 rounded-lg bg-gray-50 px-4 py-3 text-sm text-gray-700">
            <span>Log in to join the conversation.</span>
            <button
              type="button"
              className="btn-primary text-sm"
              onClick={() => void signIn('keycloak', { callbackUrl: `${window.location.pathname}#comments` })}
              data-testid="comment-sign-in"
            >
              Log in to comment
            </button>
          </div>
        )}
      </div>

      {notice && (
        <p className={`mt-3 rounded-lg px-3 py-2 text-sm ${notice.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900'}`} role="status" data-testid="comment-notice">{notice.text}</p>
      )}

      {loading && !data ? (
        <p className="mt-6 text-sm text-gray-500">Loading comments…</p>
      ) : comments.length === 0 ? (
        <p className="mt-6 text-sm text-muted">No comments yet.</p>
      ) : (
        <ol className="mt-6 space-y-6">
          {comments.map((comment) => (
            <li key={comment.id}>
              <CommentItem
                comment={comment}
                canComment={access.canComment}
                signedIn={signedIn}
                onReply={() => setReplyTo(comment.id)}
                refresh={refetch}
                setNotice={setNotice}
              />
              {((comment.replies ?? []).length > 0 || replyTo === comment.id) && (
                <ol className="ml-6 mt-4 space-y-4 border-l border-gray-100 pl-4 sm:ml-12">
                  {(comment.replies ?? []).map((reply) => (
                    <li key={reply.id}>
                      <CommentItem
                        comment={reply}
                        canComment={access.canComment}
                        signedIn={signedIn}
                        onReply={comment.status === 'VISIBLE' ? () => setReplyTo(comment.id) : undefined}
                        refresh={refetch}
                        setNotice={setNotice}
                      />
                    </li>
                  ))}
                  {replyTo === comment.id && (
                    <li>
                      <CommentForm
                        submitLabel="Reply"
                        busy={adding}
                        autoFocus
                        placeholder={`Reply to ${comment.author.displayName || 'this comment'}`}
                        onCancel={() => setReplyTo(null)}
                        onSubmit={(body) => submit(body, comment.id)}
                      />
                    </li>
                  )}
                </ol>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
