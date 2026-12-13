'use client';

import Link from 'next/link';
import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { AlertTriangle, ArrowLeft, ExternalLink, Eye, EyeOff, Pencil, Plus, Trash2 } from 'lucide-react';
import RoleGate from '@/components/auth/RoleGate';
import { BLOG_KIND_LABELS, BLOG_POST_FIELDS, BLOG_STATUS_LABELS, formatBlogDate, publishMessage } from '@/lib/blog';

// Dashboard > My posts: a teacher's (or admin's) own posts and articles,
// with their status, why the filter held one or an admin removed it, and
// publish / take off / delete.

const MY_POSTS = gql`query MyBlogPosts { myBlogPosts { ${BLOG_POST_FIELDS} } }`;
const PUBLISH = gql`mutation PublishBlogPost($id: ID!) { publishBlogPost(id: $id) { outcome messages post { ${BLOG_POST_FIELDS} } } }`;
const UNPUBLISH = gql`mutation UnpublishBlogPost($id: ID!) { unpublishBlogPost(id: $id) { ${BLOG_POST_FIELDS} } }`;
const DELETE = gql`mutation DeleteBlogPost($id: ID!) { deleteBlogPost(id: $id) }`;

const STATUS_STYLES: Record<string, string> = {
  DRAFT: 'bg-gray-100 text-gray-700',
  PUBLISHED: 'bg-emerald-50 text-emerald-700',
  HELD: 'bg-amber-50 text-amber-800',
  REMOVED: 'bg-red-50 text-red-700',
};

function MyPosts() {
  const { data, loading, refetch } = useQuery(MY_POSTS, { fetchPolicy: 'cache-and-network' });
  const [publish] = useMutation(PUBLISH);
  const [unpublish] = useMutation(UNPUBLISH);
  const [remove] = useMutation(DELETE);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const posts: any[] = data?.myBlogPosts ?? [];

  async function run(action: () => Promise<any>, success?: (result: any) => { ok: boolean; text: string }) {
    setMessage(null);
    try {
      const result = await action();
      if (success) setMessage(success(result));
      await refetch();
    } catch (error: any) {
      setMessage({ ok: false, text: error?.graphQLErrors?.[0]?.message ?? error?.message ?? 'That did not work.' });
    }
  }

  return (
    <main className="mx-auto box-content max-w-5xl px-4 py-10 sm:px-6">
      <Link href="/dashboard" className="inline-flex items-center gap-1 text-sm text-gray-600 hover:text-gray-900"><ArrowLeft className="h-4 w-4" /> Dashboard</Link>
      <div className="mt-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-serif text-3xl font-bold text-ink">My posts</h1>
          <p className="mt-1 text-sm text-gray-600">
            Posts and articles you publish appear on the <Link href="/blog" className="text-primary-700 underline">blog</Link>, on your author page and with a share link.
            Every text is checked automatically before it goes live.
          </p>
        </div>
        <Link href="/dashboard/blog/new" className="btn-primary inline-flex items-center gap-2" data-testid="blog-new"><Plus className="h-4 w-4" /> New post</Link>
      </div>

      {message && <p className={`mt-6 rounded-lg px-4 py-3 text-sm ${message.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900'}`} role="status">{message.text}</p>}

      {loading && !data ? (
        <p className="mt-8 text-sm text-gray-500">Loading…</p>
      ) : posts.length === 0 ? (
        <div className="card mt-8 p-8 text-center">
          <p className="font-medium text-ink">You have not written anything yet.</p>
          <p className="mt-1 text-sm text-gray-600">Share a practice tip, a piece you love or a story from your lessons - it helps students find you.</p>
        </div>
      ) : (
        <ul className="mt-8 space-y-3">
          {posts.map((post) => (
            <li key={post.id} className="card p-5" data-testid="my-blog-post">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-xs">
                    <span className={`rounded-full px-2 py-0.5 font-medium ${STATUS_STYLES[post.status] ?? ''}`}>{BLOG_STATUS_LABELS[post.status] ?? post.status}</span>
                    <span className="text-muted">{BLOG_KIND_LABELS[post.kind]} · {post.categoryLabel} · {post.publishedAt ? `published ${formatBlogDate(post.publishedAt)}` : `saved ${formatBlogDate(post.updatedAt)}`}</span>
                  </p>
                  <h2 className="mt-1.5 font-semibold text-ink">{post.title}</h2>
                </div>
                <div className="flex flex-wrap gap-2">
                  {post.status === 'PUBLISHED' && (
                    <Link href={`/blog/${post.slug}`} className="btn-secondary inline-flex items-center gap-1.5 text-sm"><ExternalLink className="h-4 w-4" /> View</Link>
                  )}
                  {post.status !== 'REMOVED' && (
                    <Link href={`/dashboard/blog/${post.id}`} className="btn-secondary inline-flex items-center gap-1.5 text-sm"><Pencil className="h-4 w-4" /> Edit</Link>
                  )}
                  {post.status === 'DRAFT' && (
                    <button type="button" className="btn-primary inline-flex items-center gap-1.5 text-sm" onClick={() => run(() => publish({ variables: { id: post.id } }), (r) => publishMessage(r.data.publishBlogPost))}>
                      <Eye className="h-4 w-4" /> Publish
                    </button>
                  )}
                  {(post.status === 'PUBLISHED' || post.status === 'HELD') && (
                    <button type="button" className="btn-secondary inline-flex items-center gap-1.5 text-sm" onClick={() => run(() => unpublish({ variables: { id: post.id } }), () => ({ ok: true, text: 'Taken off the blog - it is a draft again.' }))}>
                      <EyeOff className="h-4 w-4" /> Take off
                    </button>
                  )}
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 rounded-lg px-2 text-sm text-gray-500 hover:text-red-700"
                    onClick={() => { if (window.confirm(`Delete "${post.title}"? This cannot be undone.`)) void run(() => remove({ variables: { id: post.id } }), () => ({ ok: true, text: 'Deleted.' })); }}
                    aria-label={`Delete ${post.title}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
              {post.status === 'HELD' && post.heldReasons.length > 0 && (
                <p className="mt-3 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>An admin checks this before it appears: {post.heldReasons.join(' ')} You can also edit it - a clean version goes live at once.</span>
                </p>
              )}
              {post.status === 'REMOVED' && (
                <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">Removed by an admin: {post.removedReason}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

export default function MyPostsPage() {
  return (
    <RoleGate allow={['TEACHER', 'ADMIN']} callbackUrl="/dashboard/blog">
      <MyPosts />
    </RoleGate>
  );
}
