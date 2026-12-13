import { ImageResponse } from 'next/og';
import { serverGraphql } from '@/lib/serverGraphql';

// The link preview image of a post without its own cover (1200x630):
// title, author and category on the brand colours.

export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = 'MyMusic.Coach blog post';

const QUERY = `query BlogPostImage($slug: String!) { blogPost(slug: $slug) { title status categoryLabel author { displayName } } }`;

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const data = await serverGraphql<{ blogPost: { title: string; status: string; categoryLabel: string; author: { displayName: string } } | null }>(QUERY, { slug });
  const post = data?.blogPost?.status === 'PUBLISHED' ? data.blogPost : null;
  const title = post?.title ?? 'MyMusic.Coach Blog';
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: 72, background: 'linear-gradient(135deg, #1e2a78 0%, #3346c8 100%)', color: 'white', fontFamily: 'serif' }}>
        <div style={{ display: 'flex', fontSize: 30, opacity: 0.85, fontFamily: 'sans-serif' }}>{post ? post.categoryLabel : 'Blog'}</div>
        <div style={{ display: 'flex', fontSize: title.length > 70 ? 56 : 68, fontWeight: 700, lineHeight: 1.12 }}>{title}</div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 30, fontFamily: 'sans-serif' }}>
          <span>{post ? post.author.displayName : ''}</span>
          <span style={{ fontWeight: 700 }}>MyMusic.Coach</span>
        </div>
      </div>
    ),
    size,
  );
}
