'use client';

import Link from 'next/link';
import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { AlertTriangle, CheckCircle2, ExternalLink, PenLine, Trash2 } from 'lucide-react';
import { BlogCommentsSection, CheckDetails, CommentBansSection, COMMENT_QUEUE_COUNTS, ModerationRulesSection } from './BlogModerationAdmin';
import { BLOG_KIND_LABELS, BLOG_POST_FIELDS, BLOG_STATUS_LABELS, formatBlogDate } from '@/lib/blog';

// Admin > Blog: every post and article. Posts the content filter held wait
// here for a release; any post can be removed with a reason the author sees.
// Both are in the admin change log (area "blog").

const POSTS = gql`
  query AdminBlogPosts($status: BlogStatus, $limit: Int, $offset: Int) {
    adminBlogPosts(status: $status, limit: $limit, offset: $offset) { totalCount nodes { ${BLOG_POST_FIELDS} checkDetails } }
  }
`;
const HELD_COUNT = gql`query AdminBlogHeldCount { adminBlogPosts(status: HELD, limit: 1) { totalCount } }`;
const RELEASE = gql`mutation ReleaseBlogPost($id: ID!) { releaseBlogPost(id: $id) { id status } }`;
const REMOVE = gql`mutation RemoveBlogPost($id: ID!, $reason: String!) { removeBlogPost(id: $id, reason: $reason) { id status } }`;

const FILTERS = [
  { id: 'HELD', label: 'Waiting for a check' },
  { id: 'PUBLISHED', label: 'Published' },
  { id: 'DRAFT', label: 'Drafts' },
  { id: 'REMOVED', label: 'Removed' },
  { id: '', label: 'All' },
];

function BlogPostsSection() {
  const [status, setStatus] = useState('HELD');
  const [page, setPage] = useState(0);
  const { data, loading, refetch } = useQuery(POSTS, { variables: { status: status || null, limit: 25, offset: page * 25 }, fetchPolicy: 'cache-and-network' });
  const { data: held, refetch: refetchHeld } = useQuery(HELD_COUNT, { fetchPolicy: 'cache-and-network' });
  const [release] = useMutation(RELEASE);
  const [remove] = useMutation(REMOVE);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const posts: any[] = data?.adminBlogPosts?.nodes ?? [];
  const total = data?.adminBlogPosts?.totalCount ?? 0;
  const heldCount = held?.adminBlogPosts?.totalCount ?? 0;

  async function act(fn: () => Promise<unknown>, text: string) {
    setMessage(null);
    try {
      await fn();
      setMessage({ ok: true, text });
      await Promise.all([refetch(), refetchHeld()]);
    } catch (error: any) {
      setMessage({ ok: false, text: error?.graphQLErrors?.[0]?.message ?? error?.message ?? 'That did not work.' });
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-2">
        {FILTERS.map((filter) => (
          <button
            key={filter.label}
            type="button"
            onClick={() => { setStatus(filter.id); setPage(0); }}
            className={`rounded-full border px-3 py-1 text-sm ${status === filter.id ? 'border-primary-600 bg-primary-600 text-white' : 'border-gray-200 bg-white text-gray-700'}`}
          >
            {filter.label}{filter.id === 'HELD' && heldCount > 0 ? ` (${heldCount})` : ''}
          </button>
        ))}
      </div>

      {message && <p className={`rounded-lg px-4 py-3 text-sm ${message.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`} role="status">{message.text}</p>}

      {loading && !data ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : posts.length === 0 ? (
        <p className="rounded-lg border border-dashed border-gray-200 p-6 text-center text-sm text-gray-500">{status === 'HELD' ? 'Nothing waiting for a check.' : 'No posts here.'}</p>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
          {posts.map((post) => (
            <li key={post.id} className="space-y-2 p-4" data-testid="admin-blog-post">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs text-muted">
                    {BLOG_STATUS_LABELS[post.status]} · {BLOG_KIND_LABELS[post.kind]} · {post.categoryLabel} · by {post.author.displayName} · {formatBlogDate(post.publishedAt ?? post.updatedAt)}
                  </p>
                  <p className="mt-0.5 font-medium text-ink">{post.title}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {post.status === 'PUBLISHED' && <Link href={`/blog/${post.slug}`} target="_blank" className="btn-secondary inline-flex items-center gap-1.5 text-sm"><ExternalLink className="h-4 w-4" /> View</Link>}
                  {post.status === 'HELD' && (
                    <button type="button" className="btn-primary inline-flex items-center gap-1.5 text-sm" onClick={() => act(() => release({ variables: { id: post.id } }), `Released - "${post.title}" is live.`)}>
                      <CheckCircle2 className="h-4 w-4" /> Release
                    </button>
                  )}
                  {post.status !== 'REMOVED' && (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-1.5 text-sm text-red-700 hover:bg-red-50"
                      onClick={() => {
                        const reason = window.prompt(`Remove "${post.title}"? The author sees this reason:`, '');
                        if (reason && reason.trim()) void act(() => remove({ variables: { id: post.id, reason: reason.trim() } }), `Removed "${post.title}".`);
                      }}
                    >
                      <Trash2 className="h-4 w-4" /> Remove
                    </button>
                  )}
                </div>
              </div>
              {post.status === 'HELD' && post.heldReasons.length > 0 && (
                <p className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {post.heldReasons.join(' ')}</p>
              )}
              {post.status === 'REMOVED' && post.removedReason && <p className="text-sm text-red-800">Reason: {post.removedReason}</p>}
              {(post.status === 'HELD' || post.status === 'PUBLISHED') && <CheckDetails lines={post.checkDetails} />}
              {(post.status === 'HELD' || post.status === 'DRAFT') && (
                <details className="rounded-lg bg-gray-50 px-3 py-2 text-sm">
                  <summary className="cursor-pointer text-gray-700">Read the text</summary>
                  <p className="mt-2 whitespace-pre-wrap break-words text-gray-700">{post.body}</p>
                </details>
              )}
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

const SECTIONS = [
  { id: 'posts', label: 'Posts' },
  { id: 'comments', label: 'Comments' },
  { id: 'rules', label: 'Filter rules' },
  { id: 'blocked', label: 'Blocked people' },
] as const;

export function BlogAdminTab() {
  const [section, setSection] = useState<(typeof SECTIONS)[number]['id']>('posts');
  const { data: heldPosts, refetch: refetchPosts } = useQuery(HELD_COUNT, { fetchPolicy: 'cache-and-network' });
  const { data: commentCounts, refetch: refetchComments } = useQuery(COMMENT_QUEUE_COUNTS, { fetchPolicy: 'cache-and-network' });
  const waiting: Record<string, number> = {
    posts: heldPosts?.adminBlogPosts?.totalCount ?? 0,
    comments: (commentCounts?.held?.totalCount ?? 0) + (commentCounts?.reported?.totalCount ?? 0),
  };
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-ink">Blog</h2>
          <p className="mt-1 max-w-2xl text-sm text-gray-600">
            Teachers and admins publish directly. The content filter holds posts that need a look (unknown links, insults, spam) and refuses threats and hate speech.
            Students comment and reply; 3 reports hide a comment until you decide. Release or remove posts and comments - the writer sees your reason.
          </p>
        </div>
        <div className="flex gap-2">
          <Link href="/blog" target="_blank" className="btn-secondary inline-flex items-center gap-1.5 text-sm"><ExternalLink className="h-4 w-4" /> /blog</Link>
          <Link href="/dashboard/blog/new" className="btn-primary inline-flex items-center gap-1.5 text-sm"><PenLine className="h-4 w-4" /> Write a post</Link>
        </div>
      </div>


      <div className="flex flex-wrap gap-1 border-b border-gray-200" role="tablist" aria-label="Blog moderation">
        {SECTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={section === item.id}
            onClick={() => { setSection(item.id); void refetchPosts(); void refetchComments(); }}
            className={`-mb-px border-b-2 px-4 py-2 text-sm font-medium ${section === item.id ? 'border-primary-600 text-primary-700' : 'border-transparent text-gray-600 hover:text-ink'}`}
          >
            {item.label}
            {waiting[item.id] ? <span className="ml-1.5 rounded-full bg-amber-100 px-1.5 text-xs text-amber-900">{waiting[item.id]}</span> : null}
          </button>
        ))}
      </div>
      {section === 'posts' && <BlogPostsSection />}
      {section === 'comments' && <BlogCommentsSection onChange={() => void refetchComments()} />}
      {section === 'rules' && <ModerationRulesSection />}
      {section === 'blocked' && <CommentBansSection />}
    </div>
  );
}
