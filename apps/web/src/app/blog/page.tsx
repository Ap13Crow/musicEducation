import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { Newspaper, Rss } from 'lucide-react';
import { PageHeader } from '@/components/PillarHeader';
import { BlogSearchBar } from '@/components/blog/BlogSearchBar';
import { APP_URL, serverGraphql } from '@/lib/serverGraphql';
import { BLOG_CARD_FIELDS, type BlogCard } from '@/lib/blog';
import { PostCard } from '@/components/blog/PostCard';
import { BlogAddButton } from '@/components/blog/BlogAddButton';

// The blog (docs/plans/blog.md): posts and articles by our teachers and the
// MyMusic.Coach team, rendered on the server for readers and search engines.

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 12;

const BLOG_LIST = `
  query BlogList($filter: BlogPostFilter, $limit: Int, $offset: Int) {
    blogCategories { id label }
    blogPosts(filter: $filter, limit: $limit, offset: $offset) { totalCount nodes { ${BLOG_CARD_FIELDS} } }
  }
`;

export const metadata: Metadata = {
  title: 'Blog',
  description: 'Practice tips, repertoire, technique and stories from MyMusic.Coach teachers - for musicians of every style and level.',
  alternates: { canonical: `${APP_URL}/blog`, types: { 'application/rss+xml': `${APP_URL}/blog/rss.xml` } },
  openGraph: { title: 'MyMusic.Coach Blog', description: 'Practice tips, repertoire, technique and stories from our teachers.', url: `${APP_URL}/blog`, siteName: 'MyMusic.Coach', type: 'website' },
};

type Search = { q?: string; category?: string; kind?: string; tag?: string; page?: string };

function hrefWith(current: Search, change: Partial<Search>): string {
  const next = { ...current, ...change };
  if (!('page' in change)) delete next.page;
  const params = new URLSearchParams(Object.entries(next).filter(([, value]) => value) as [string, string][]);
  const query = params.toString();
  return query ? `/blog?${query}` : '/blog';
}

export default async function BlogPage({ searchParams }: { searchParams: Promise<Search> }) {
  const search = await searchParams;
  const page = Math.max(1, Number(search.page) || 1);
  const filter = {
    ...(search.category ? { category: search.category } : {}),
    ...(search.kind === 'POST' || search.kind === 'ARTICLE' ? { kind: search.kind } : {}),
    ...(search.tag ? { tag: search.tag } : {}),
    ...(search.q?.trim() ? { search: search.q.trim().slice(0, 100) } : {}),
  };
  const data = await serverGraphql<{ blogCategories: { id: string; label: string }[]; blogPosts: { totalCount: number; nodes: BlogCard[] } }>(
    BLOG_LIST,
    { filter, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE },
  );
  const posts = data?.blogPosts.nodes ?? [];
  const total = data?.blogPosts.totalCount ?? 0;
  const categories = data?.blogCategories ?? [];
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const filtered = Boolean(search.q?.trim() || search.category || search.kind || search.tag);

  return (
    <main className="min-h-screen bg-gray-50">
      {/* Header - the same as Teachers, Events and Library. */}
      <div className="border-b border-gray-200 bg-white px-6 py-10">
        <div className="mx-auto flex max-w-6xl flex-wrap items-end justify-between gap-4">
          <div>
            <PageHeader chip={{ label: 'Blog', icon: Newspaper, className: 'bg-rose-50 text-rose-600' }} title="Practice Tips, Repertoire and Stories">
              Posts and articles from our teachers - for musicians of every style and level.
            </PageHeader>
          </div>
          <div className="flex items-center gap-3">
            <a href="/blog/rss.xml" className="inline-flex items-center gap-1.5 text-sm text-gray-600 hover:text-primary-700"><Rss className="h-4 w-4" /> RSS</a>
          </div>
        </div>
      </div>

      <section className="mx-auto box-content max-w-6xl px-6 py-10">
        <Suspense fallback={null}><BlogSearchBar categories={categories} /></Suspense>
        {filtered && <p className="mb-4 text-sm text-gray-600" data-testid="blog-result-count">{total === 1 ? '1 post' : `${total} posts`}</p>}
        {posts.length > 0 ? (
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {posts.map((post) => <PostCard key={post.id} post={post} />)}
          </div>
        ) : (
          <div className="card mx-auto max-w-xl p-10 text-center" data-testid="blog-empty">
            <p className="font-medium text-ink">{filtered ? 'No posts match your search.' : 'The first posts are on their way.'}</p>
            <p className="mt-2 text-sm text-gray-600">Meanwhile, browse our <Link href="/courses" className="text-primary-700 underline">courses</Link>, meet our <Link href="/teachers" className="text-primary-700 underline">teachers</Link> or explore the <Link href="/library" className="text-primary-700 underline">Library</Link>.</p>
          </div>
        )}
        {pages > 1 && (
          <nav className="mt-10 flex items-center justify-center gap-4 text-sm" aria-label="Pages">
            {page > 1 && <Link href={hrefWith(search, { page: String(page - 1) })} className="btn-secondary">Newer</Link>}
            <span className="text-gray-600">Page {page} of {pages}</span>
            {page < pages && <Link href={hrefWith(search, { page: String(page + 1) })} className="btn-secondary">Older</Link>}
          </nav>
        )}
      </section>
      <BlogAddButton mode="write" />
    </main>
  );
}
