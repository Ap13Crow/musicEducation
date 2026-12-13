import type { MetadataRoute } from 'next';
import { APP_URL, serverGraphql } from '@/lib/serverGraphql';

// sitemap.xml for search engines: the main pages, published courses, public
// teacher profiles, blog posts and public Library items.

export const dynamic = 'force-dynamic';

const STATIC_PATHS = ['/', '/courses', '/teachers', '/events', '/library', '/library/digitise', '/blog', '/about', '/become-teacher', '/membership', '/terms', '/privacy'];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const data = await serverGraphql<{ sitemapEntries: Array<{ path: string; lastModified: string | null }> }>('query Sitemap { sitemapEntries { path lastModified } }', {});
  return [
    ...STATIC_PATHS.map((path) => ({ url: `${APP_URL}${path === '/' ? '' : path}` })),
    ...(data?.sitemapEntries ?? []).map((entry) => ({ url: `${APP_URL}${entry.path}`, ...(entry.lastModified ? { lastModified: entry.lastModified } : {}) })),
  ];
}
