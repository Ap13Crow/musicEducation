import type { Writable } from 'node:stream';
import type { PrismaClient } from '@my-music-coach/database';
import { writeZip, type ZipEntry } from './zipStream.js';
import { verifyLinkToken } from './signedLinks.js';

// The ZIP download of an order's recordings: every file of the order's
// private Library items, while they still belong to the customer. Reached
// through a signed link that only the order page hands out to the owner
// (and admins) - another account never gets one, and an unsigned or
// tampered link finds nothing.

type Db = PrismaClient | any;

export const ZIP_STATUSES = ['FILES_READY', 'RETURN_SHIPPED', 'COMPLETED'];

const EXTENSIONS: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/flac': 'flac',
};

// Replaced in tests (no object store there).
export const zipObjectSource = {
  async open(sha256: string) {
    const { readLibraryObject } = await import('./libraryMediaStore.js');
    return (await readLibraryObject(sha256)).body;
  },
};

export async function orderZipEntries(prisma: Db, number: string, token: unknown): Promise<{ order: any; entries: ZipEntry[] } | null> {
  const order = await prisma.digitisationOrder.findUnique({ where: { number: String(number) } });
  if (!order || !verifyLinkToken('order-zip', order.id, token) || !ZIP_STATUSES.includes(order.status)) return null;
  const items = await prisma.libraryItem.findMany({
    where: { digitisationOrderId: order.id, uploadedById: order.userId, hiddenAt: null },
    orderBy: { ingestedAt: 'asc' },
    include: { media: { where: { kind: 'FILE' }, orderBy: { position: 'asc' }, include: { object: { select: { contentType: true } } } } },
  });
  const entries: ZipEntry[] = [];
  items.forEach((item: any, index: number) => {
    const folder = `${String(index + 1).padStart(2, '0')} ${item.title}`;
    for (const media of item.media) {
      const ext = EXTENSIONS[media.object?.contentType ?? ''] ?? 'bin';
      const label = media.label || `Track ${media.position + 1}`;
      entries.push({
        name: `${order.number}/${folder}/${String(media.position + 1).padStart(2, '0')} ${label}.${ext}`,
        open: () => zipObjectSource.open(media.sha256),
        modified: item.ingestedAt,
      });
    }
  });
  return entries.length ? { order, entries } : null;
}

export async function streamOrderZip(out: Writable, entries: ZipEntry[]) {
  return writeZip(out, entries);
}
