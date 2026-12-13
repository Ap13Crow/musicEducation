import type { Metadata } from 'next';
import Link from 'next/link';
import { Rss } from 'lucide-react';
import { APP_URL, serverGraphql } from '@/lib/serverGraphql';
import { BLOG_CARD_FIELDS, type BlogCard } from '@/lib/blog';
import { PostCard } from '@/components/blog/PostCard';
import { WriteButton } from '@/components/blog/WriteButton';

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

type Search = { category?: string; kind?: string; tag?: string; page?: string };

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
  };
  const data = await serverGraphql<{ blogCategories: { id: string; label: string }[]; blogPosts: { totalCount: number; nodes: BlogCard[] } }>(
    BLOG_LIST,
    { filter, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE },
  );
  const posts = data?.blogPosts.nodes ?? [];
  const total = data?.blogPosts.totalCount ?? 0;
  const categories = data?.blogCategories ?? [];
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const chip = (active: boolean) =>
    `inline-flex min-h-[2.25rem] items-center rounded-full border px-3 text-sm ${active ? 'border-primary-600 bg-primary-600 text-white' : 'border-gray-200 bg-white text-gray-700 hover:border-primary-300'}`;

  return (
    <main className="min-h-screen bg-gray-50">
      <section className="border-b border-gray-100 bg-white">
        <div className="mx-auto box-content max-w-6xl px-4 py-12 sm:px-6">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="max-w-2xl">
              <h1 className="font-serif text-4xl font-bold text-ink">Blog</h1>
              <p className="mt-3 text-gray-600">Practice tips, repertoire, technique and stories from our teachers - for musicians of every style and level.</p>
            </div>
            <div className="flex items-center gap-3">
              <a href="/blog/rss.xml" className="inline-flex items-center gap-1.5 text-sm text-gray-600 hover:text-primary-700"><Rss className="h-4 w-4" /> RSS</a>
              <WriteButton />
            </div>
          </div>
          <nav className="mt-8 flex flex-wrap gap-2" aria-label="Categories">
            <Link href={hrefWith(search, { category: undefined })} className={chip(!search.category)}>All</Link>
            {categories.map((category) => (
              <Link key={category.id} href={hrefWith(search, { category: category.id })} className={chip(search.category === category.id)}>{category.label}</Link>
            ))}
          </nav>
          <nav className="mt-3 flex flex-wrap gap-4 text-sm" aria-label="Kind">
            {[{ id: undefined, label: 'Everything' }, { id: 'ARTICLE', label: 'Articles' }, { id: 'POST', label: 'Posts' }].map((kind) => (
              <Link key={kind.label} href={hrefWith(search, { kind: kind.id })} className={search.kind === kind.id ? 'font-semibold text-primary-700' : 'text-gray-600 hover:text-primary-700'}>
                {kind.label}
              </Link>
            ))}
            {search.tag && <span className="text-gray-600">Tag: <strong>#{search.tag}</strong> · <Link href={hrefWith(search, { tag: undefined })} className="text-primary-700 underline">clear</Link></span>}
          </nav>
        </div>
      </section>

      <section className="mx-auto box-content max-w-6xl px-4 py-10 sm:px-6">
        {posts.length > 0 ? (
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {posts.map((post) => <PostCard key={post.id} post={post} />)}
          </div>
        ) : (
          <div className="card mx-auto max-w-xl p-10 text-center" data-testid="blog-empty">
            <p className="font-medium text-ink">{search.category || search.kind || search.tag ? 'Nothing here yet.' : 'The first posts are on their way.'}</p>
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
    </main>
  );
}
