import type { BlogAuthor } from '@/lib/blog';

export function AuthorAvatar({ author, size = 40 }: { author: Pick<BlogAuthor, 'displayName' | 'imageUrl'>; size?: number }) {
  const initials = author.displayName.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase();
  return author.imageUrl ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={author.imageUrl} alt="" width={size} height={size} className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />
  ) : (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-primary-100 font-semibold text-primary-700"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.38) }}
    >
      {initials}
    </span>
  );
}
