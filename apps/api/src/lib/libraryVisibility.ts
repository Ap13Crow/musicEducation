import { createHmac, timingSafeEqual } from 'crypto';
import { Prisma } from '@my-music-coach/database';

// Who may see a Library item. PUBLIC items are the open Library. PRIVATE
// items (e.g. a customer's digitised records) and RELEASE_PENDING items
// (asked to become public, waiting for an admin) are seen only by their
// owner (uploadedById) and admins. Admin moderation (hiddenAt) hides an
// item from everyone, owners included.
//
// Every query that lists or opens LibraryItems for a viewer must go through
// visibleItemWhere / visibleItemSql / canViewItem - see
// docs/plans/digitisation-service.md, slice 1, for the list of places.

export type Viewer = { id: string; role?: string | null } | null | undefined;

export const PUBLIC_ITEM_WHERE = { hiddenAt: null, visibility: 'PUBLIC' } as const;

export function isAdmin(viewer: Viewer): boolean {
  return viewer?.role === 'ADMIN';
}

// Prisma where-fragment for items this viewer may see.
export function visibleItemWhere(viewer: Viewer): Record<string, unknown> {
  if (isAdmin(viewer)) return { hiddenAt: null };
  // An owner's own non-public recording, unless they deleted it (it is in
  // their Deleted recordings until restored - lib/recordingDeletion.ts).
  if (viewer?.id) return { hiddenAt: null, OR: [{ visibility: 'PUBLIC' }, { uploadedById: viewer.id, deleteAfter: null, ownerRemovedAt: null }] };
  return { ...PUBLIC_ITEM_WHERE };
}

// Same rule for raw SQL on "LibraryItem" (optionally aliased).
export function visibleItemSql(viewer: Viewer, alias = ''): Prisma.Sql {
  const col = (name: string) => Prisma.raw(alias ? `${alias}."${name}"` : `"${name}"`);
  if (isAdmin(viewer)) return Prisma.sql`${col('hiddenAt')} IS NULL`;
  if (viewer?.id) {
    return Prisma.sql`${col('hiddenAt')} IS NULL AND (${col('visibility')} = 'PUBLIC' OR (${col('uploadedById')} = ${viewer.id} AND ${col('deleteAfter')} IS NULL AND ${col('ownerRemovedAt')} IS NULL))`;
  }
  return Prisma.sql`${col('hiddenAt')} IS NULL AND ${col('visibility')} = 'PUBLIC'`;
}

export function canViewItem(
  viewer: Viewer,
  item: { hiddenAt?: Date | null; visibility?: string | null; uploadedById?: string | null; deleteAfter?: Date | null; ownerRemovedAt?: Date | null } | null | undefined,
): boolean {
  if (!item || item.hiddenAt) return false;
  if ((item.visibility ?? 'PUBLIC') === 'PUBLIC') return true;
  if (isAdmin(viewer)) return true;
  return Boolean(viewer?.id && item.uploadedById === viewer.id && !item.deleteAfter && !item.ownerRemovedAt);
}

export function isPrivateItem(item: { visibility?: string | null } | null | undefined): boolean {
  return (item?.visibility ?? 'PUBLIC') !== 'PUBLIC';
}

// --- Signed media links for non-public items --------------------------------
// <audio>, <img> and download requests carry no bearer token, so the media
// routes cannot check the viewer. Instead the GraphQL fields - which only
// resolve for a viewer allowed to see the item - hand out URLs carrying a
// short-lived signature over the item id. One signature covers every file of
// the item. Public items never get (or need) one.

const MEDIA_LINK_TTL_SECONDS = 12 * 60 * 60;

function mediaSignature(itemId: string, expires: number): string {
  return createHmac('sha256', process.env.JWT_SECRET!).update(`library-media:${itemId}:${expires}`).digest('base64url');
}

// "<expires>.<signature>", the value of the ?t= query parameter.
export function mediaToken(itemId: string, now = Date.now()): string {
  const expires = Math.floor(now / 1000) + MEDIA_LINK_TTL_SECONDS;
  return `${expires}.${mediaSignature(itemId, expires)}`;
}

export function verifyMediaToken(itemId: string, token: unknown, now = Date.now()): boolean {
  if (typeof token !== 'string') return false;
  const [expiresText, signature] = token.split('.');
  const expires = Number(expiresText);
  if (!Number.isInteger(expires) || !signature || expires < Math.floor(now / 1000)) return false;
  const expected = Buffer.from(mediaSignature(itemId, expires));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// Adds the signature to a media URL of a non-public item; public URLs pass
// through unchanged (so they stay cacheable and shareable).
export function itemMediaUrl(item: { id: string; visibility?: string | null }, url: string): string;
export function itemMediaUrl(item: { id: string; visibility?: string | null }, url: string | null): string | null;
export function itemMediaUrl(item: { id: string; visibility?: string | null }, url: string | null): string | null {
  if (!url || !isPrivateItem(item) || !url.startsWith('/api/library/items/')) return url;
  return `${url}${url.includes('?') ? '&' : '?'}t=${mediaToken(item.id)}`;
}

// For the media routes: may this request read this item's files?
export function mediaRequestAllowed(
  item: { id: string; hiddenAt?: Date | null; visibility?: string | null },
  token: unknown,
): boolean {
  if (item.hiddenAt) return false;
  return !isPrivateItem(item) || verifyMediaToken(item.id, token);
}
