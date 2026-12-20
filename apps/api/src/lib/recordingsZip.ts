import type { PrismaClient } from '@my-music-coach/database';
import type { ZipEntry } from './zipStream.js';
import { verifyLinkToken } from './signedLinks.js';
import { zipObjectSource } from './digitisationZip.js';

// "Download all as .zip" on My recordings (docs/plans/teacher-recordings.md
// step 3): every file of the person's own private and pending uploads - the
// recordings their space counts - so they can keep them when a storage plan
// ends. Digitised records have their own ZIP per order. Reached through a
// signed link that myRecordingStorage hands out to the owner only.

const EXTENSIONS: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'video/mp4': 'mp4',
  'application/pdf': 'pdf',
};

const clean = (text: string) => text.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Recording';

export async function privateRecordingZipEntries(prisma: PrismaClient, userId: string, token: unknown): Promise<ZipEntry[] | null> {
  if (!verifyLinkToken('recordings-zip', String(userId), token)) return null;
  const items = await (prisma as any).libraryItem.findMany({
    where: { source: 'UPLOAD', uploadedById: String(userId), visibility: { not: 'PUBLIC' }, digitisationOrderId: null, ownerRemovedAt: null },
    orderBy: { ingestedAt: 'asc' },
    include: { media: { where: { kind: 'FILE' }, orderBy: { position: 'asc' }, include: { object: { select: { contentType: true } } } } },
  });
  const entries: ZipEntry[] = [];
  items.forEach((item: any, index: number) => {
    const folder = `${String(index + 1).padStart(3, '0')} ${clean(item.title)}`;
    for (const media of item.media) {
      const ext = EXTENSIONS[media.object?.contentType ?? ''] ?? 'bin';
      const label = clean(media.label || `Track ${media.position + 1}`);
      entries.push({
        name: `My recordings/${folder}/${String(media.position + 1).padStart(2, '0')} ${label}.${ext}`,
        open: () => zipObjectSource.open(media.sha256),
        modified: item.ingestedAt,
      });
    }
  });
  return entries.length ? entries : null;
}
