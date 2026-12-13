import type { MetadataRoute } from 'next';
import { APP_URL } from '@/lib/serverGraphql';

// Search engines may index the public site; private areas stay out.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: ['/admin', '/dashboard', '/profile', '/support', '/payment', '/onboarding', '/api/', '/library/digitise/orders', '/library/digitise/checkout', '/auth'] }],
    sitemap: `${APP_URL}/sitemap.xml`,
  };
}
