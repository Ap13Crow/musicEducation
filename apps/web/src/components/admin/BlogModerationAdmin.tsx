'use client';

import Link from 'next/link';
import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { Ban, CheckCircle2, Plus, Trash2, XCircle } from 'lucide-react';
import { formatBlogDate } from '@/lib/blog';

// Admin > Blog > Comments, Filter rules and Blocked people
// (docs/plans/blog.md, slice 2). Every action is in the admin change log.

const ADMIN_COMMENT_FIELDS = `
  id postId parentId body status createdAt editedAt heldReasons removedReason reportCount
  author { id displayName }
  post { id title slug }
  reports { reason createdAt }
  checkDetails
`;
const COMMENTS = gql`
  query AdminBlogComments($status: String, $limit: Int, $offset: Int) {
    adminBlogComments(status: $status, limit: $limit, offset: $offset) { totalCount nodes { ${ADMIN_COMMENT_FIELDS} } }
  }
`;
export const COMMENT_QUEUE_COUNTS = gql`
  query AdminBlogCommentCounts {
    held: adminBlogComments(status: "HELD", limit: 1) { totalCount }
    reported: adminBlogComments(status: "REPORTED", limit: 1) { totalCount }
  }
`;
const RELEASE = gql`mutation ReleaseBlogComment($id: ID!) { releaseBlogComment(id: $id) { id status } }`;
const REMOVE = gql`mutation RemoveBlogComment($id: ID!, $reason: String!) { removeBlogComment(id: $id, reason: $reason) { id status } }`;
const DISMISS = gql`mutation DismissBlogCommentReports($id: ID!) { dismissBlogCommentReports(id: $id) { id reportCount } }`;
const BLOCK = gql`mutation BlockBlogCommenter($userId: ID!, $reason: String!) { blockBlogCommenter(userId: $userId, reason: $reason) }`;
const UNBLOCK = gql`mutation UnblockBlogCommenter($userId: ID!) { unblockBlogCommenter(userId: $userId) }`;
const RULES = gql`query AdminModerationRules { adminModerationRules { id kind pattern action category note enabled createdAt } }`;
const SAVE_RULE = gql`mutation SaveModerationRule($id: ID, $input: ModerationRuleInput!) { saveModerationRule(id: $id, input: $input) { id } }`;
const DELETE_RULE = gql`mutation DeleteModerationRule($id: ID!) { deleteModerationRule(id: $id) }`;
const STATUS = gql`query AdminModerationStatus { adminModerationStatus { enabled ready model revision holdThreshold error } }`;
const SET_THRESHOLD = gql`mutation SetModerationHoldThreshold($value: Float!) { setModerationHoldThreshold(value: $value) { enabled ready model revision holdThreshold error } }`;
const BANS = gql`query AdminBlogCommentBans { adminBlogCommentBans { reason createdAt user { id displayName } } }`;

const REPORT_LABELS: Record<string, string> = { HATE: 'hate', HARASSMENT: 'insult or harassment', SPAM: 'spam', OFF_TOPIC: 'off topic', OTHER: 'other' };
const COMMENT_FILTERS = [
  { id: 'HELD', label: 'Waiting for a check' },
  { id: 'REPORTED', label: 'Reported' },
  { id: 'VISIBLE', label: 'Visible' },
  { id: 'REMOVED', label: 'Removed' },
  { id: '', label: 'All' },
];

type Notice = { ok: boolean; text: string } | null;
const errorText = (error: any) => error?.graphQLErrors?.[0]?.message ?? error?.message ?? 'That did not work.';

function NoticeLine({ notice }: { notice: Notice }) {
  if (!notice) return null;
  return <p className={`rounded-lg px-4 py-3 text-sm ${notice.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`} role="status">{notice.text}</p>;
}

// What the automatic check found last time (stage, rule, score or match).
export function CheckDetails({ lines }: { lines?: string[] }) {
  if (!lines?.length) return null;
  return (
    <details className="text-xs text-gray-600" data-testid="check-details">
      <summary className="cursor-pointer select-none">Check details</summary>
      <ul className="mt-1 space-y-0.5 font-mono">{lines.map((line, index) => <li key={index} className="break-words">{line}</li>)}</ul>
    </details>
  );
}

function TextAnalysisCard() {
  const { data, refetch } = useQuery(STATUS, { fetchPolicy: 'cache-and-network' });
  const [save, { loading }] = useMutation(SET_THRESHOLD);
  const [value, setValue] = useState<string>('');
  const [notice, setNotice] = useState<Notice>(null);
  const status = data?.adminModerationStatus;
  const current = status?.holdThreshold ?? 0.8;
  const state = !status ? 'Checking…' : !status.enabled ? 'Off (development)' : status.ready ? 'Running' : `Not available${status.error ? ` (${status.error})` : ''}`;
  return (
    <div className="card space-y-3 p-4" data-testid="text-analysis">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-medium text-ink">Text analysis</p>
          <p className="mt-0.5 max-w-2xl text-sm text-gray-600">
            After the word rules, an open-source classifier on our own server scores every post and comment for hurtful language (it never sends text elsewhere) and follows links to where they really lead.
            It can only hold a text for you - never refuse it. While it is not available, texts with links to other websites are held.
          </p>
        </div>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${status?.ready ? 'bg-emerald-50 text-emerald-700' : status?.enabled ? 'bg-red-50 text-red-700' : 'bg-gray-100 text-gray-600'}`} data-testid="text-analysis-state">{state}</span>
      </div>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={async (event) => {
          event.preventDefault();
          setNotice(null);
          try {
            await save({ variables: { value: Number(value) } });
            setNotice({ ok: true, text: 'Saved.' });
            setValue('');
            await refetch();
          } catch (error) {
            setNotice({ ok: false, text: errorText(error) });
          }
        }}
      >
        <label className="text-sm">
          <span className="text-gray-600">Hold from score (now {current.toFixed(2)})</span>
          <input type="number" min={0.5} max={0.99} step={0.05} value={value} onChange={(event) => setValue(event.target.value)} placeholder={current.toFixed(2)} className="input mt-1 w-28" aria-label="Hold threshold" />
        </label>
        <button type="submit" className="btn-secondary text-sm" disabled={loading || !value}>Save</button>
        <span className="text-xs text-muted">Lower holds more (0.50 strict, 0.99 lenient). 0.80 held no harmless text in our tests.</span>
      </form>
      {status?.model && <p className="text-xs text-muted">Model: {status.model} ({status.revision?.slice(0, 7)})</p>}
      <NoticeLine notice={notice} />
    </div>
  );
}

export function reportSummary(reports: Array<{ reason: string }>): string {
  const counts = new Map<string, number>();
  for (const report of reports) counts.set(report.reason, (counts.get(report.reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => `${count}× ${REPORT_LABELS[reason] ?? reason.toLowerCase()}`).join(', ');
}

export function BlogCommentsSection({ onChange }: { onChange?: () => void }) {
  const [status, setStatus] = useState('HELD');
  const [page, setPage] = useState(0);
  const { data, loading, refetch } = useQuery(COMMENTS, { variables: { status: status || null, limit: 25, offset: page * 25 }, fetchPolicy: 'cache-and-network' });
  const { data: counts, refetch: refetchCounts } = useQuery(COMMENT_QUEUE_COUNTS, { fetchPolicy: 'cache-and-network' });
  const [release] = useMutation(RELEASE);
  const [remove] = useMutation(REMOVE);
  const [dismiss] = useMutation(DISMISS);
  const [block] = useMutation(BLOCK);
  const [notice, setNotice] = useState<Notice>(null);
  const comments: any[] = data?.adminBlogComments?.nodes ?? [];
  const total = data?.adminBlogComments?.totalCount ?? 0;
  const badge: Record<string, number> = { HELD: counts?.held?.totalCount ?? 0, REPORTED: counts?.reported?.totalCount ?? 0 };

  async function act(fn: () => Promise<unknown>, text: string) {
    setNotice(null);
    try {
      await fn();
      setNotice({ ok: true, text });
      await Promise.all([refetch(), refetchCounts()]);
      onChange?.();
    } catch (error) {
      setNotice({ ok: false, text: errorText(error) });
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {COMMENT_FILTERS.map((filter) => (
          <button
            key={filter.label}
            type="button"
            onClick={() => { setStatus(filter.id); setPage(0); }}
            className={`rounded-full border px-3 py-1 text-sm ${status === filter.id ? 'border-primary-600 bg-primary-600 text-white' : 'border-gray-200 bg-white text-gray-700'}`}
          >
            {filter.label}{badge[filter.id] ? ` (${badge[filter.id]})` : ''}
          </button>
        ))}
      </div>
      <NoticeLine notice={notice} />
      {loading && !data ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : comments.length === 0 ? (
        <p className="rounded-lg border border-dashed border-gray-200 p-6 text-center text-sm text-gray-500">{status === 'HELD' || status === 'REPORTED' ? 'Nothing to check.' : 'No comments here.'}</p>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
          {comments.map((comment) => (
            <li key={comment.id} className="space-y-2 p-4" data-testid="admin-blog-comment">
              <p className="text-xs text-muted">
                {comment.status === 'HELD' ? 'Waiting for a check' : comment.status === 'REMOVED' ? 'Removed' : comment.status === 'DELETED' ? 'Deleted by the writer' : 'Visible'}
                {' · '}{comment.author.displayName}{' · '}{formatBlogDate(comment.createdAt)}{comment.parentId ? ' · reply' : ''}{' · on '}
                <Link href={`/blog/${comment.post.slug}#comment-${comment.id}`} target="_blank" className="text-primary-700 hover:underline">{comment.post.title}</Link>
              </p>
              <p className="whitespace-pre-wrap break-words rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-800">{comment.body}</p>
              {comment.heldReasons.length > 0 && <p className="text-sm text-amber-900">Held: {comment.heldReasons.join(' ')}</p>}
              {comment.reports.length > 0 && <p className="text-sm text-red-800">Reported: {reportSummary(comment.reports)}</p>}
              <CheckDetails lines={comment.checkDetails} />
              {comment.status === 'REMOVED' && <p className="text-sm text-red-800">Reason: {comment.removedReason}</p>}
              <div className="flex flex-wrap gap-2">
                {comment.status === 'HELD' && (
                  <button type="button" className="btn-primary inline-flex items-center gap-1.5 text-sm" onClick={() => act(() => release({ variables: { id: comment.id } }), 'Released - the comment is visible.')}>
                    <CheckCircle2 className="h-4 w-4" /> Release
                  </button>
                )}
                {comment.status === 'VISIBLE' && comment.reports.length > 0 && (
                  <button type="button" className="btn-secondary inline-flex items-center gap-1.5 text-sm" onClick={() => act(() => dismiss({ variables: { id: comment.id } }), 'Reports dismissed - the comment stays.')}>
                    <XCircle className="h-4 w-4" /> Keep, dismiss reports
                  </button>
                )}
                {(comment.status === 'HELD' || comment.status === 'VISIBLE') && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-1.5 text-sm text-red-700 hover:bg-red-50"
                    onClick={() => {
                      const reason = window.prompt('Remove this comment? The writer sees this reason:', '');
                      if (reason && reason.trim()) void act(() => remove({ variables: { id: comment.id, reason: reason.trim() } }), 'Comment removed.');
                    }}
                  >
                    <Trash2 className="h-4 w-4" /> Remove
                  </button>
                )}
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm text-gray-600 hover:text-red-700"
                  onClick={() => {
                    const reason = window.prompt(`Block ${comment.author.displayName} from commenting? Reason (for the admin log):`, '');
                    if (reason && reason.trim()) void act(() => block({ variables: { userId: comment.author.id, reason: reason.trim() } }), `${comment.author.displayName} can no longer comment.`);
                  }}
                >
                  <Ban className="h-4 w-4" /> Block writer
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {total > 25 && (
        <div className="flex items-center gap-3 text-sm">
          <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)} className="btn-secondary">Previous</button>
          <span className="text-gray-600">{page * 25 + 1}-{Math.min(total, (page + 1) * 25)} of {total}</span>
          <button type="button" disabled={(page + 1) * 25 >= total} onClick={() => setPage(page + 1)} className="btn-secondary">Next</button>
        </div>
      )}
    </div>
  );
}

const EMPTY_RULE = { kind: 'TEXT', pattern: '', action: 'HOLD', category: 'SPAM', note: '' };

export function ModerationRulesSection() {
  const { data, loading, refetch } = useQuery(RULES, { fetchPolicy: 'cache-and-network' });
  const [save, { loading: saving }] = useMutation(SAVE_RULE);
  const [remove] = useMutation(DELETE_RULE);
  const [form, setForm] = useState(EMPTY_RULE);
  const [notice, setNotice] = useState<Notice>(null);
  const rules: any[] = data?.adminModerationRules ?? [];

  async function run(fn: () => Promise<unknown>, text: string) {
    setNotice(null);
    try {
      await fn();
      setNotice({ ok: true, text });
      await refetch();
      return true;
    } catch (error) {
      setNotice({ ok: false, text: errorText(error) });
      return false;
    }
  }

  return (
    <div className="space-y-4">
      <TextAnalysisCard />
      <p className="max-w-3xl text-sm text-gray-600">
        Extra rules on top of the built-in checks for threats, hate speech, insults, spam and unsafe links. They apply to new and changed posts and comments.
        A word rule matches whole text (use plain words or a regular expression); a domain rule matches a link&apos;s website and its subdomains.
      </p>
      <form
        className="card grid gap-3 p-4 sm:grid-cols-[minmax(11rem,auto)_minmax(0,1fr)_minmax(11rem,auto)_8rem_auto] sm:items-end"
        onSubmit={async (event) => {
          event.preventDefault();
          const ok = await run(() => save({ variables: { input: { ...form, note: form.note || null } } }), 'Rule added.');
          if (ok) setForm(EMPTY_RULE);
        }}
      >
        <label className="text-sm">
          <span className="text-gray-600">Type</span>
          <select className="input mt-1 w-full" aria-label="Rule type" value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value, action: event.target.value === 'TEXT' && form.action === 'ALLOW' ? 'HOLD' : form.action })}>
            <option value="TEXT">Word or phrase</option>
            <option value="DOMAIN">Website</option>
          </select>
        </label>
        <label className="text-sm">
          <span className="text-gray-600">{form.kind === 'DOMAIN' ? 'Domain' : 'Word, phrase or pattern'}</span>
          <input className="input mt-1 w-full" value={form.pattern} onChange={(event) => setForm({ ...form, pattern: event.target.value })} placeholder={form.kind === 'DOMAIN' ? 'example.com' : 'cheap lessons'} maxLength={200} aria-label="Pattern" />
        </label>
        <label className="text-sm">
          <span className="text-gray-600">Then</span>
          <select className="input mt-1 w-full" aria-label="Rule action" value={form.action} onChange={(event) => setForm({ ...form, action: event.target.value })}>
            <option value="HOLD">Hold for a check</option>
            <option value="BLOCK">Refuse</option>
            {form.kind === 'DOMAIN' && <option value="ALLOW">Allow</option>}
          </select>
        </label>
        <label className="text-sm">
          <span className="text-gray-600">Category</span>
          <input className="input mt-1 w-full" value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value })} maxLength={30} />
        </label>
        <button type="submit" className="btn-primary inline-flex items-center justify-center gap-1.5 text-sm" disabled={saving || !form.pattern.trim()}><Plus className="h-4 w-4" /> Add</button>
      </form>
      <NoticeLine notice={notice} />
      {loading && !data ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : rules.length === 0 ? (
        <p className="rounded-lg border border-dashed border-gray-200 p-6 text-center text-sm text-gray-500">No extra rules yet - only the built-in checks run.</p>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
          {rules.map((rule) => (
            <li key={rule.id} className="flex flex-wrap items-center gap-3 p-3 text-sm" data-testid="moderation-rule">
              <span className="rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-600">{rule.kind === 'DOMAIN' ? 'Website' : 'Words'}</span>
              <code className="min-w-0 flex-1 break-all text-ink">{rule.pattern}</code>
              <span className={`text-xs font-medium ${rule.action === 'BLOCK' ? 'text-red-700' : rule.action === 'ALLOW' ? 'text-emerald-700' : 'text-amber-800'}`}>
                {rule.action === 'BLOCK' ? 'Refuse' : rule.action === 'ALLOW' ? 'Allow' : 'Hold'}
              </span>
              <span className="text-xs text-muted">{rule.category.toLowerCase().replace(/_/g, ' ')}</span>
              <label className="inline-flex items-center gap-1.5 text-xs text-gray-600">
                <input
                  type="checkbox"
                  checked={rule.enabled}
                  onChange={(event) => void run(() => save({ variables: { id: rule.id, input: { kind: rule.kind, pattern: rule.pattern, action: rule.action, category: rule.category, note: rule.note, enabled: event.target.checked } } }), event.target.checked ? 'Rule on.' : 'Rule off.')}
                  className="h-4 w-4 rounded border-gray-300"
                />
                On
              </label>
              <button type="button" className="text-gray-500 hover:text-red-700" aria-label={`Delete rule ${rule.pattern}`} onClick={() => { if (window.confirm(`Delete the rule "${rule.pattern}"?`)) void run(() => remove({ variables: { id: rule.id } }), 'Rule deleted.'); }}>
                <Trash2 className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function CommentBansSection() {
  const { data, loading, refetch } = useQuery(BANS, { fetchPolicy: 'cache-and-network' });
  const [unblock] = useMutation(UNBLOCK);
  const [notice, setNotice] = useState<Notice>(null);
  const bans: any[] = data?.adminBlogCommentBans ?? [];
  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">People blocked here can still read the blog but cannot comment. Block someone from a comment under Comments.</p>
      <NoticeLine notice={notice} />
      {loading && !data ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : bans.length === 0 ? (
        <p className="rounded-lg border border-dashed border-gray-200 p-6 text-center text-sm text-gray-500">Nobody is blocked.</p>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
          {bans.map((ban) => (
            <li key={ban.user.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
              <span className="font-medium text-ink">{ban.user.displayName}</span>
              <span className="min-w-0 flex-1 text-gray-600">{ban.reason}</span>
              <span className="text-xs text-muted">since {formatBlogDate(ban.createdAt)}</span>
              <button
                type="button"
                className="btn-secondary text-sm"
                onClick={async () => {
                  try {
                    await unblock({ variables: { userId: ban.user.id } });
                    setNotice({ ok: true, text: `${ban.user.displayName} can comment again.` });
                    await refetch();
                  } catch (error) {
                    setNotice({ ok: false, text: errorText(error) });
                  }
                }}
              >
                Unblock
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
