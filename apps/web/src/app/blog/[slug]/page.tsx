import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft, CalendarCheck } from 'lucide-react';
import { APP_URL, serverGraphql } from '@/lib/serverGraphql';
import { BLOG_CARD_FIELDS, BLOG_KIND_LABELS, BLOG_POST_FIELDS, formatBlogDate, type BlogAuthor, type BlogCard } from '@/lib/blog';
import { BlogMarkdown } from '@/components/blog/BlogMarkdown';
import { AuthorAvatar } from '@/components/blog/AuthorAvatar';
import { PostCard } from '@/components/blog/PostCard';
import { ShareButton } from '@/components/blog/ShareButton';
import { BlogAddButton } from '@/components/blog/BlogAddButton';
import { Comments } from '@/components/blog/Comments';

// One post or article. Server-rendered with Open Graph / Twitter card data
// (link previews on Facebook, WhatsApp, LinkedIn, X ...) and Article
// structured data for search engines.

export const dynamic = 'force-dynamic';

type Post = BlogCard & {
  summary: string | null; body: string; language: string; contentUpdatedAt: string | null; shareUrl: string; author: BlogAuthor;
};

const POST = `query BlogPostPage($slug: String!) { blogPost(slug: $slug) { ${BLOG_POST_FIELDS} } }`;
const RELATED = `
  query BlogRelated($category: String!) {
    blogPosts(filter: { category: $category }, limit: 4) { nodes { ${BLOG_CARD_FIELDS} } }
  }
`;

async function loadPost(slug: string): Promise<Post | null> {
  const data = await serverGraphql<{ blogPost: Post | null }>(POST, { slug });
  const post = data?.blogPost;
  // Only what everybody may see: drafts and held posts are previewed in the
  // editor, not here.
  return post && (post as any).status === 'PUBLISHED' ? post : null;
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const post = await loadPost(slug);
  if (!post) return { title: 'Blog' };
  const image = post.coverImageUrl ?? `${APP_URL}/blog/${post.slug}/opengraph-image`;
  return {
    title: post.title,
    description: post.excerpt,
    authors: [{ name: post.author.displayName, url: `${APP_URL}/blog/author/${post.author.id}` }],
    alternates: { canonical: post.url },
    openGraph: {
      type: 'article',
      title: post.title,
      description: post.excerpt,
      url: post.url,
      siteName: 'MyMusic.Coach',
      locale: post.language,
      publishedTime: post.publishedAt ?? undefined,
      modifiedTime: post.contentUpdatedAt ?? undefined,
      authors: [post.author.displayName],
      section: post.categoryLabel,
      tags: post.tags,
      images: [{ url: image, alt: post.coverImageAlt ?? post.title }],
    },
    twitter: { card: 'summary_large_image', title: post.title, description: post.excerpt, images: [image] },
  };
}

export default async function BlogPostPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = await loadPost(slug);
  if (!post) notFound();
  const related = (await serverGraphql<{ blogPosts: { nodes: BlogCard[] } }>(RELATED, { category: post.category }))?.blogPosts.nodes
    .filter((other) => other.id !== post.id)
    .slice(0, 3) ?? [];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': post.kind === 'ARTICLE' ? 'Article' : 'SocialMediaPosting',
    headline: post.title,
    description: post.excerpt,
    image: post.coverImageUrl ? [post.coverImageUrl] : [`${APP_URL}/blog/${post.slug}/opengraph-image`],
    datePublished: post.publishedAt,
    dateModified: post.contentUpdatedAt ?? post.publishedAt,
    inLanguage: post.language,
    articleSection: post.categoryLabel,
    keywords: post.tags.join(', '),
    mainEntityOfPage: post.url,
    author: { '@type': 'Person', name: post.author.displayName, url: `${APP_URL}/blog/author/${post.author.id}` },
    publisher: { '@type': 'Organization', name: 'MyMusic.Coach', url: APP_URL },
  };
  const author = post.author;
  const teacherUrl = author.teacherProfileId ? `/teachers/${author.teacherProfileId}` : null;

  return (
    <main className="min-h-screen bg-white">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }} />
      <article className="mx-auto box-content max-w-3xl px-4 pb-16 pt-10 sm:px-6" lang={post.language}>
        <Link href="/blog" className="inline-flex items-center gap-1 text-sm text-gray-600 hover:text-gray-900"><ArrowLeft className="h-4 w-4" /> Blog</Link>
        <p className="mt-6 text-xs font-semibold uppercase tracking-wide text-primary-700">
          <Link href={`/blog?category=${post.category}`} className="hover:underline">{post.categoryLabel}</Link>
          <span className="font-normal normal-case tracking-normal text-muted"> · {BLOG_KIND_LABELS[post.kind]}</span>
        </p>
        {/* A post's title is its first words: kept for search engines and
            screen readers, not shown twice. */}
        <h1 className={post.kind === 'POST' ? 'sr-only' : 'mt-2 font-serif text-3xl font-bold leading-tight text-ink sm:text-4xl'}>{post.title}</h1>
        {post.summary && <p className="mt-4 text-lg text-gray-600">{post.summary}</p>}

        <div className="mt-6 flex flex-wrap items-center justify-between gap-4 border-y border-gray-100 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <AuthorAvatar author={author} size={44} />
            <div className="min-w-0 text-sm">
              <Link href={`/blog/author/${author.id}`} className="font-semibold text-ink hover:text-primary-700">{author.displayName}</Link>
              <p className="text-muted">
                {formatBlogDate(post.publishedAt)}
                {post.kind === 'ARTICLE' && <> · {post.readingMinutes} min read</>}
                {post.contentUpdatedAt && <> · Updated {formatBlogDate(post.contentUpdatedAt)}</>}
                {post.commentCount > 0 && <> · <a href="#comments" className="hover:text-primary-700">{post.commentCount} {post.commentCount === 1 ? 'comment' : 'comments'}</a></>}
              </p>
            </div>
          </div>
          <ShareButton url={post.url} title={post.title} />
        </div>

        {post.coverImageUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={post.coverImageUrl} alt={post.coverImageAlt ?? ''} className="mt-8 h-auto w-full rounded-2xl" />
        )}

        <BlogMarkdown body={post.body} className={post.kind === 'POST' ? 'mt-6 [&_p]:text-xl' : 'mt-8'} />

        {post.tags.length > 0 && (
          <ul className="mt-10 flex flex-wrap gap-2" aria-label="Tags">
            {post.tags.map((tag) => (
              <li key={tag}><Link href={`/blog?tag=${encodeURIComponent(tag)}`} className="rounded-full bg-gray-100 px-3 py-1 text-sm text-gray-700 hover:bg-primary-50 hover:text-primary-700">#{tag}</Link></li>
            ))}
          </ul>
        )}

        <aside className="card mt-12 flex flex-col gap-4 p-6 sm:flex-row sm:items-center" data-testid="blog-author-box">
          <AuthorAvatar author={author} size={64} />
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-ink">{author.displayName}</p>
            {author.headline && <p className="text-sm text-gray-600">{author.headline} on MyMusic.Coach</p>}
            <p className="mt-1 text-sm"><Link href={`/blog/author/${author.id}`} className="text-primary-700 hover:underline">More from {author.displayName}</Link></p>
          </div>
          {teacherUrl ? (
            <Link href={teacherUrl} className="btn-primary inline-flex shrink-0 items-center gap-2"><CalendarCheck className="h-4 w-4" /> Book a lesson</Link>
          ) : (
            <Link href="/teachers" className="btn-primary inline-flex shrink-0 items-center gap-2"><CalendarCheck className="h-4 w-4" /> Find a teacher</Link>
          )}
        </aside>

        <Comments postId={post.id} initialCount={post.commentCount} />
      </article>
      <BlogAddButton mode="comment" />

      {related.length > 0 && (
        <section className="border-t border-gray-100 bg-gray-50">
          <div className="mx-auto box-content max-w-6xl px-4 py-12 sm:px-6">
            <h2 className="font-serif text-2xl font-bold text-ink">More on {post.categoryLabel.toLowerCase()}</h2>
            <div className="mt-6 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {related.map((other) => <PostCard key={other.id} post={other} />)}
            </div>
          </div>
        </section>
      )}
    </main>
  );
}
