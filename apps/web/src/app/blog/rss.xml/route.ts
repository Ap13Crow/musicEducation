import { APP_URL, serverGraphql } from '@/lib/serverGraphql';

// RSS 2.0 feed of the newest posts and articles.

export const dynamic = 'force-dynamic';

const QUERY = `query BlogFeed { blogPosts(limit: 30) { nodes { title excerpt url publishedAt categoryLabel author { displayName } } } }`;

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export async function GET() {
  const data = await serverGraphql<{ blogPosts: { nodes: Array<{ title: string; excerpt: string; url: string; publishedAt: string; categoryLabel: string; author: { displayName: string } }> } }>(QUERY, {});
  const items = (data?.blogPosts.nodes ?? []).map((post) => `
    <item>
      <title>${escape(post.title)}</title>
      <link>${escape(post.url)}</link>
      <guid isPermaLink="true">${escape(post.url)}</guid>
      <description>${escape(post.excerpt)}</description>
      <category>${escape(post.categoryLabel)}</category>
      <dc:creator>${escape(post.author.displayName)}</dc:creator>
      <pubDate>${new Date(post.publishedAt).toUTCString()}</pubDate>
    </item>`).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>MyMusic.Coach Blog</title>
    <link>${APP_URL}/blog</link>
    <description>Practice tips, repertoire, technique and stories from MyMusic.Coach teachers.</description>
    <language>en</language>
    <atom:link href="${APP_URL}/blog/rss.xml" rel="self" type="application/rss+xml" />${items}
  </channel>
</rss>`;
  return new Response(xml, { headers: { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'public, max-age=900' } });
}
