import Link from 'next/link';
import { BLOG_KIND_LABELS, formatBlogDate, type BlogCard } from '@/lib/blog';
import { AuthorAvatar } from './AuthorAvatar';

// One post or article in a list (blog, author page, related posts).
export function PostCard({ post }: { post: BlogCard }) {
  return (
    <article className="card card-linked flex flex-col overflow-hidden p-0" data-testid="blog-card">
      {post.coverImageUrl && (
        <div className="aspect-[16/9] overflow-hidden bg-gray-100">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={post.coverImageUrl} alt={post.coverImageAlt ?? ''} loading="lazy" className="h-full w-full object-cover" />
        </div>
      )}
      <div className="flex flex-1 flex-col p-5">
        <p className="text-xs font-semibold uppercase tracking-wide text-primary-700">
          {post.categoryLabel}
          <span className="font-normal normal-case tracking-normal text-muted"> · {BLOG_KIND_LABELS[post.kind] ?? post.kind}</span>
        </p>
        {post.kind === 'POST' ? (
          // A post is its text - no separate title (it is the first words).
          <p className="mt-2 line-clamp-5 text-gray-800">
            <Link href={`/blog/${post.slug}`} className="stretched-link hover:text-primary-700">{post.excerpt}</Link>
          </p>
        ) : (
          <>
            <h2 className="mt-2 font-serif text-xl font-bold leading-snug text-ink">
              <Link href={`/blog/${post.slug}`} className="stretched-link hover:text-primary-700">{post.title}</Link>
            </h2>
            <p className="mt-2 line-clamp-3 text-sm text-gray-600">{post.excerpt}</p>
          </>
        )}
        <div className="mt-auto flex items-start gap-2 pt-4 text-xs leading-5 text-muted">
          <AuthorAvatar author={post.author} size={28} />
          <span className="min-w-0">
            <Link href={`/blog/author/${post.author.id}`} className="card-above font-medium text-gray-700 hover:text-primary-700">{post.author.displayName}</Link>
            {post.publishedAt && <> · {formatBlogDate(post.publishedAt)}</>}
            {post.kind === 'ARTICLE' && <> · {post.readingMinutes} min read</>}
          </span>
        </div>
      </div>
    </article>
  );
}
