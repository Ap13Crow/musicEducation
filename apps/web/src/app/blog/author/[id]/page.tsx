import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft, CalendarCheck } from 'lucide-react';
import { APP_URL, serverGraphql } from '@/lib/serverGraphql';
import { BLOG_AUTHOR_FIELDS, BLOG_CARD_FIELDS, type BlogAuthor, type BlogCard } from '@/lib/blog';
import { AuthorAvatar } from '@/components/blog/AuthorAvatar';
import { PostCard } from '@/components/blog/PostCard';

export const dynamic = 'force-dynamic';

const QUERY = `
  query BlogAuthorPage($id: ID!) {
    blogAuthor(id: $id) { ${BLOG_AUTHOR_FIELDS} }
    blogPosts(filter: { authorId: $id }, limit: 60) { totalCount nodes { ${BLOG_CARD_FIELDS} } }
  }
`;

type Data = { blogAuthor: BlogAuthor | null; blogPosts: { totalCount: number; nodes: BlogCard[] } };

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const author = (await serverGraphql<Data>(QUERY, { id }))?.blogAuthor;
  if (!author) return { title: 'Blog' };
  return {
    title: `${author.displayName} - Blog`,
    description: `Posts and articles by ${author.displayName}${author.headline ? `, ${author.headline.toLowerCase()}` : ''} on MyMusic.Coach.`,
    alternates: { canonical: `${APP_URL}/blog/author/${author.id}` },
  };
}

export default async function BlogAuthorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const data = await serverGraphql<Data>(QUERY, { id });
  const author = data?.blogAuthor;
  if (!author) notFound();
  const posts = data?.blogPosts.nodes ?? [];
  return (
    <main className="min-h-screen bg-gray-50">
      <section className="border-b border-gray-100 bg-white">
        <div className="mx-auto box-content max-w-6xl px-4 py-10 sm:px-6">
          <Link href="/blog" className="inline-flex items-center gap-1 text-sm text-gray-600 hover:text-gray-900"><ArrowLeft className="h-4 w-4" /> Blog</Link>
          <div className="mt-6 flex flex-wrap items-center gap-5">
            <AuthorAvatar author={author} size={80} />
            <div className="min-w-0 flex-1">
              <h1 className="font-serif text-3xl font-bold text-ink">{author.displayName}</h1>
              {author.headline && <p className="mt-1 text-gray-600">{author.headline}</p>}
              <p className="mt-1 text-sm text-muted">{data!.blogPosts.totalCount} post{data!.blogPosts.totalCount === 1 ? '' : 's'}</p>
            </div>
            {author.teacherProfileId && (
              <Link href={`/teachers/${author.teacherProfileId}`} className="btn-primary inline-flex items-center gap-2"><CalendarCheck className="h-4 w-4" /> Book a lesson</Link>
            )}
          </div>
        </div>
      </section>
      <section className="mx-auto box-content max-w-6xl px-4 py-10 sm:px-6">
        <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {posts.map((post) => <PostCard key={post.id} post={post} />)}
        </div>
      </section>
    </main>
  );
}
