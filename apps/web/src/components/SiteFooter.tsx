import Link from 'next/link';

const FOOTER_GROUPS = [
  {
    title: 'Learn',
    links: [
      { href: '/courses', label: 'Courses' },
      { href: '/teachers', label: 'Find a Teacher' },
      { href: '/events', label: 'Events' },
      { href: '/library', label: 'Library' },
    ],
  },
  {
    title: 'Platform',
    links: [
      { href: '/blog', label: 'Blog' },
      { href: '/about', label: 'About' },
      { href: '/become-teacher', label: 'Become a Teacher' },
      { href: '/support', label: 'Help & support' },
    ],
  },
  {
    title: 'Legal',
    links: [
      { href: '/privacy', label: 'Privacy Policy' },
      { href: '/terms', label: 'Terms of Service' },
    ],
  },
];

// On every page (root layout). Anything fixed to the bottom of the screen
// (the digitise order bar on phones, the blog's + button) sets
// --fixed-bottom-bar to the room it takes, so the end of the footer is never
// hidden under it.
export default function SiteFooter() {
  return (
    <footer
      className="border-t border-line bg-surface px-6 pt-12 print:hidden"
      style={{ paddingBottom: 'calc(3rem + var(--fixed-bottom-bar, 0px))' }}
      data-testid="site-footer"
    >
      <div className="mx-auto max-w-6xl">
        {/* Columns as wide as their links, the group centred: equal room
            left and right (e2e/site-footer.spec.ts measures it). */}
        <nav aria-label="Footer" className="mb-8 grid grid-cols-[repeat(2,auto)] justify-center gap-x-16 gap-y-8 sm:grid-cols-[repeat(3,auto)] sm:gap-x-24 lg:gap-x-32">
          {FOOTER_GROUPS.map((group) => (
            <div key={group.title} data-testid="site-footer-group">
              <h2 className="mb-3 text-base font-semibold text-ink">{group.title}</h2>
              <ul className="space-y-2 text-sm text-muted">
                {group.links.map((link) => (
                  <li key={link.href}>
                    <Link href={link.href} className="hover:text-primary-600">{link.label}</Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        <p className="text-center text-xs text-muted" data-testid="site-footer-end">
          © {new Date().getFullYear()} MyMusic.Coach · mymusic.coach. Open-source · Built with ❤️ for musicians.
        </p>
      </div>
    </footer>
  );
}
