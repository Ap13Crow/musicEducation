import { NextResponse } from 'next/server';
import { APP_URL, serverGraphql } from '@/lib/serverGraphql';

// Short share link of a blog post: /b/<shortId> -> /blog/<slug>.

const QUERY = `query BlogShortLink($shortId: String!) { blogPostByShortId(shortId: $shortId) { slug status } }`;

export async function GET(_: Request, { params }: { params: Promise<{ shortId: string }> }) {
  const { shortId } = await params;
  const data = await serverGraphql<{ blogPostByShortId: { slug: string; status: string } | null }>(QUERY, { shortId });
  const post = data?.blogPostByShortId;
  return NextResponse.redirect(`${APP_URL}${post?.status === 'PUBLISHED' ? `/blog/${post.slug}` : '/blog'}`, 308);
}
