import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '@my-music-coach/database';
import { deleteStoredUpload, libraryMediaStoreConfigured, readStoredUpload, sha256Hex, storeLibraryObject } from './libraryMediaStore.js';
import { StorageBudget, freeUnusedObjects, itemObjectHashes, storageAccount } from './recordingStorage.js';
import { isOwnedUploadUrl, localKeyFromUrl } from './storage.js';
import { libraryShareUrl } from './libraryLinks.js';
import { relinkLibraryWorksSoon } from './libraryWorkLinks.js';
import { checkReleaseInput, createReleaseRequest, type ReleaseInput } from './recordingRelease.js';
import { logger } from '../utils/logger.js';

// Recordings uploaded by teachers and admins (LibrarySource UPLOAD).
//
// PRIVATE (the default since docs/plans/teacher-recordings.md): only the
// uploader and admins see it; the uploader keeps every right, needs no
// rights grant, may delete it, and it takes their storage space
// (lib/recordingStorage.ts - 5 GB free for teachers, no limit for admins).
//
// PUBLIC: in the public Library - the same player,
// the same noise-reduction versions (lib/audioRestoration.ts) - and their
// uploader can present them in courses and on event cards.
//
// Every upload grants mymusic.coach unlimited and unrestricted use
// (RIGHTS_GRANT, confirmed by the uploader and stored word for word with
// the date), so an upload belongs to the platform: its uploader may correct
// its labels but never delete it - only an admin removes Library items
// (bad quality, a licence problem, ...). Under copyright (the default) other
// teachers may listen to it and share its link with students, but only the
// uploader and admins may use it in courses and events; released into the
// public domain, every teacher may (canUseInTeaching). Public recordings
// don't take the uploader's storage space.

// Accepted when publishing (teacher uploads and digitised records alike).
// 2026-12-13.1: also covers public-domain recordings, and says that the
// owner can remove a published recording from their account while it stays
// in the Library.
export const RIGHTS_GRANT_VERSION = '2026-12-13.1';
export const RIGHTS_GRANT =
  'I confirm that I made this recording myself or that every rights holder has authorised me to publish it - or that both ' +
  'the recording and the music are in the public domain - and that publishing it does not violate any existing copyright, ' +
  'licence or other agreement - neither in the music, nor in the performance, nor in the sound recording. By publishing it I ' +
  'grant mymusic.coach the unlimited and unrestricted right to use this recording: worldwide, without time limit, free of ' +
  'charge and irrevocably, in any form and in any medium - including publishing it in the public Library, using it in courses ' +
  'and at events, editing and processing it (for example noise reduction), and passing these rights on. I understand that I ' +
  'cannot withdraw this permission: I can remove the recording from my account, but it stays in the Library; only ' +
  'mymusic.coach can remove it from there.'

const MAX_UPLOAD_BYTES = 150 * 1024 * 1024;
const MAX_TRACKS = 30;
const MAX_TAGS = 12;
const SKILL_LEVELS = ['BEGINNER', 'ELEMENTARY', 'INTERMEDIATE', 'ADVANCED', 'PROFESSIONAL'];

// What the browser says -> what we store and serve (Safari wants these).
const AUDIO_TYPES: Record<string, string> = {
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/mp4': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/aac',
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/flac': 'audio/flac',
  'audio/x-flac': 'audio/flac',
};

type User = { id: string; role: string };

// PROTECTED: the uploader keeps the copyright (named rightsHolder) -
// PUBLIC_DOMAIN: released for everyone, other teachers' courses included.
export type RecordingCopyright = 'PUBLIC_DOMAIN' | 'PROTECTED';

export interface RecordingLabels {
  title: string;
  composer: string;
  performers: string;
  date?: string | null;
  description?: string | null;
  instruments?: string[] | null;
  musicStyles?: string[] | null;
  skillLevels?: string[] | null;
  rightsHolder?: string | null;
}

export type RecordingVisibility = 'PRIVATE' | 'PUBLIC';

export interface CreateRecordingInput extends RecordingLabels, Pick<ReleaseInput, 'basis' | 'firstPublishedYear' | 'composers'> {
  tracks: Array<{ fileUrl: string; label?: string | null }>;
  // PRIVATE when left out.
  visibility?: RecordingVisibility | null;
  // PUBLIC only.
  copyright?: RecordingCopyright | null;
  rightsConfirmed?: boolean | null;
}

function badInput(message: string): never {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
}

function text(value: unknown, name: string, max: number, required: boolean): string | null {
  const trimmed = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!trimmed) {
    if (required) badInput(`Please fill in ${name}.`);
    return null;
  }
  if (trimmed.length > max) badInput(`Keep ${name} under ${max} characters.`);
  return trimmed;
}

function tags(values: unknown, name: string): string[] {
  const list = Array.isArray(values) ? values : [];
  const cleaned = [...new Set(list.map((value) => (typeof value === 'string' ? value.trim() : '')).filter(Boolean))];
  if (cleaned.length > MAX_TAGS) badInput(`Choose at most ${MAX_TAGS} ${name}.`);
  if (cleaned.some((value) => value.length > 60)) badInput(`Keep each of the ${name} under 60 characters.`);
  return cleaned;
}

// The labels shared by create and update, checked and cleaned.
export function cleanLabels(input: RecordingLabels) {
  const skillLevels = tags(input.skillLevels, 'levels');
  if (skillLevels.some((level) => !SKILL_LEVELS.includes(level))) badInput('Unknown level.');
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (description.length > 4000) badInput('Keep the description under 4,000 characters.');
  const performers = text(input.performers, 'the performers', 300, true)!;
  return {
    title: text(input.title, 'the title of the work', 300, true)!,
    creator: text(input.composer, 'the composer', 200, true)!,
    performers,
    // Shown after composer and date on the item page, and searchable (the
    // Library's search index covers documentType, not performers).
    documentType: `Performed by ${performers}`,
    date: text(input.date, 'the recording date', 40, false),
    description: description || null,
    instruments: tags(input.instruments, 'instruments'),
    musicStyles: tags(input.musicStyles, 'styles'),
    skillLevels,
  };
}

// A private recording: the uploader keeps every right.
export function privateRightsLabels(rightsHolder: string | null, year: string | null) {
  return {
    license: 'Private recording - all rights with the uploader',
    attribution: `© ${[year?.match(/\d{4}/)?.[0], rightsHolder].filter(Boolean).join(' ')}`.trim(),
  };
}

// License and credit line shown with the player.
export function rightsLabels(copyright: RecordingCopyright, rightsHolder: string | null, year: string | null) {
  if (copyright === 'PUBLIC_DOMAIN') return { license: 'Public Domain', attribution: 'Released into the public domain on mymusic.coach' };
  return {
    license: 'All rights reserved - used by mymusic.coach with permission',
    attribution: `© ${[year?.match(/\d{4}/)?.[0], rightsHolder].filter(Boolean).join(' ')}`,
  };
}

// Admins may use every recording in their courses and events. A teacher
// may use the open Library, their own uploads, and other teachers' uploads
// only once released into the public domain - a recording still under a
// teacher's copyright can be listened to and linked, not built into
// another teacher's paid courses or events.
export function canUseInTeaching(
  user: User | null | undefined,
  item: { source: string; uploadedById?: string | null; isPublicDomainWork?: boolean | null },
): boolean {
  if (!user || !['TEACHER', 'ADMIN'].includes(user.role)) return false;
  if (user.role === 'ADMIN') return true;
  // A recording removed from its uploader's account is no longer "theirs".
  const own = item.uploadedById === user.id && !(item as { ownerRemovedAt?: Date | null }).ownerRemovedAt;
  return item.source !== 'UPLOAD' || own || item.isPublicDomainWork === true;
}

export function requireRecordingOwner(user: User, item: { source: string; uploadedById: string | null } | null) {
  if (!item || item.source !== 'UPLOAD') throw new GraphQLError('Recording not found.', { extensions: { code: 'NOT_FOUND' } });
  if (user.role !== 'ADMIN' && item.uploadedById !== user.id) {
    throw new GraphQLError('Only the teacher who uploaded this recording (or an admin) may change it.', { extensions: { code: 'FORBIDDEN' } });
  }
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-1000)));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `${command} exited ${code}`))));
  });
}

// Length in seconds, or an error when the file holds no audio ffmpeg can read.
export async function probeAudio(bytes: Buffer): Promise<number | null> {
  const dir = await mkdtemp(join(tmpdir(), 'recording-'));
  try {
    const path = join(dir, 'upload');
    await writeFile(path, bytes);
    const output = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', path,
    ]);
    const parsed = JSON.parse(output || '{}');
    if (!parsed?.streams?.some((stream: any) => stream?.codec_type === 'audio')) throw new Error('no audio stream');
    const seconds = Number(parsed?.format?.duration);
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export type IngestedTrack = { label: string; sourceUrl: string; contentType: string; durationSeconds: number | null; sha256: string; key: string };

// The uploaded audio files of a recording: each must be the uploader's own
// LIBRARY_RECORDING upload and real audio; it is then moved into the
// content-addressed store. Shared by teacher uploads and the digitisation
// lab (resolvers/digitisationLab.ts), whose masters belong to a customer.
// With a budget (a private upload), each new file must fit into the
// uploader's free space before it is stored; when one doesn't, the files
// already stored for this recording are removed again.
export async function ingestUploadedTracks(
  prisma: PrismaClient,
  uploaderId: string,
  rawTracks: unknown,
  title: string,
  budget?: StorageBudget,
): Promise<IngestedTrack[]> {
  const tracks: any[] = Array.isArray(rawTracks) ? rawTracks : [];
  if (tracks.length === 0) badInput('Add at least one audio file.');
  if (tracks.length > MAX_TRACKS) badInput(`A recording can have at most ${MAX_TRACKS} tracks.`);

  // Each upload: ours, real audio, then moved into the content-addressed store.
  const files: IngestedTrack[] = [];
  try {
    for (const [index, track] of tracks.entries()) {
      const key = typeof track?.fileUrl === 'string' ? localKeyFromUrl(track.fileUrl) : null;
      if (!key || !isOwnedUploadUrl(track.fileUrl, 'LIBRARY_RECORDING', uploaderId)) {
        badInput('Each file must come from requestUploadUrl(purpose: LIBRARY_RECORDING).');
      }
      const { bytes, contentType: storedType } = await readStoredUpload(key!, MAX_UPLOAD_BYTES).catch(() =>
        badInput(`File ${index + 1} was not uploaded completely - please upload it again.`),
      );
      const contentType = AUDIO_TYPES[storedType.toLowerCase()];
      if (!contentType) badInput(`File ${index + 1} is not a supported audio format (MP3, M4A/AAC, WAV or FLAC).`);
      const durationSeconds = await probeAudio(bytes).catch(() => badInput(`File ${index + 1} does not contain audio we can play.`));
      budget?.take(sha256Hex(bytes), bytes.length, index + 1);
      const sha256 = await storeLibraryObject(prisma, bytes, contentType);
      const label = text(track.label, `the title of track ${index + 1}`, 200, false) ?? (tracks.length === 1 ? title : `Track ${index + 1}`);
      files.push({ label, sourceUrl: track.fileUrl, contentType, durationSeconds, sha256, key: key! });
    }
  } catch (error) {
    // Nothing references these yet: don't leave them on the disk.
    await freeUnusedObjects(prisma, files.map((file) => file.sha256));
    throw error;
  }
  return files;
}

export async function createLibraryRecording(prisma: PrismaClient, user: User, input: CreateRecordingInput) {
  if (!libraryMediaStoreConfigured()) {
    throw new GraphQLError('Recording uploads are not configured on this deployment yet.', { extensions: { code: 'STORAGE_NOT_CONFIGURED' } });
  }
  const labels = cleanLabels(input);
  if (input.visibility != null && input.visibility !== 'PRIVATE' && input.visibility !== 'PUBLIC') badInput('Choose private or public.');
  const isPrivate = input.visibility !== 'PUBLIC';
  if (isPrivate) return createPrivateRecording(prisma, user, input, labels);
  // Publishing: the copyright rule and the grant are checked before any
  // file is stored. A teacher's upload is saved privately and waits for an
  // admin (lib/recordingRelease.ts); an admin's goes public directly.
  const release = await checkReleaseInput(prisma, input);
  if (user.role !== 'ADMIN') {
    const item = await createPrivateRecording(prisma, user, { ...input, rightsHolder: release.rightsHolder ?? input.rightsHolder }, labels);
    return prisma.$transaction((tx) => createReleaseRequest(tx, user, item as any, release));
  }
  const copyright = release.copyright;
  const rightsHolder = release.rightsHolder;
  const files = await ingestUploadedTracks(prisma, user.id, input.tracks, labels.title);

  const grantedAt = new Date();
  const created = await prisma.libraryItem.create({
    data: {
      source: 'UPLOAD',
      ark: randomUUID(),
      category: 'AUDIO_RECORDING',
      ...labels,
      isPublicDomainWork: copyright === 'PUBLIC_DOMAIN',
      // Replaced by the item's own share link right below (shortId is
      // assigned by the database).
      permalink: '',
      files: files.map(({ label, sourceUrl, contentType, durationSeconds }) => ({ label, sourceUrl, contentType, durationSeconds })),
      ...rightsLabels(copyright, rightsHolder, labels.date),
      // The uploader's tags are the item's tags - the classifier leaves it be.
      classifiedAt: grantedAt,
      // Already in our own store: nothing for the mirror to copy.
      mirroredAt: grantedAt,
      uploadedById: user.id,
      rightsHolder,
      rightsGrant: `[${RIGHTS_GRANT_VERSION}] ${RIGHTS_GRANT}`,
      rightsGrantedAt: grantedAt,
      media: {
        create: files.map((file, position) => ({
          kind: 'FILE',
          position,
          label: file.label,
          durationSeconds: file.durationSeconds,
          sha256: file.sha256,
          sourceUrl: file.sourceUrl,
        })),
      },
    } as any,
  });
  const item = await prisma.libraryItem.update({ where: { id: created.id }, data: { permalink: libraryShareUrl(created.shortId) } });
  // The upload copies are no longer needed once the Library holds the audio.
  for (const file of files) {
    await deleteStoredUpload(file.key).catch((error) => logger.warn({ error, key: file.key }, 'Uploaded recording copy not removed'));
  }
  relinkLibraryWorksSoon(prisma);
  logger.info({ itemId: item.id, userId: user.id, tracks: files.length, copyright }, 'Library recording uploaded');
  return item;
}

// A private recording: no rights grant (the uploader keeps every right),
// only the uploader and admins see it, and it must fit into their space.
async function createPrivateRecording(prisma: PrismaClient, user: User, input: CreateRecordingInput, labels: ReturnType<typeof cleanLabels>) {
  const rightsHolder = text(input.rightsHolder, 'the rights holder', 200, false);
  const budget = new StorageBudget(await storageAccount(prisma, user));
  const files = await ingestUploadedTracks(prisma, user.id, input.tracks, labels.title, budget);
  const now = new Date();
  const created = await prisma.libraryItem.create({
    data: {
      source: 'UPLOAD',
      ark: randomUUID(),
      category: 'AUDIO_RECORDING',
      ...labels,
      visibility: 'PRIVATE',
      isPublicDomainWork: false,
      permalink: '',
      files: files.map(({ label, sourceUrl, contentType, durationSeconds }) => ({ label, sourceUrl, contentType, durationSeconds })),
      ...privateRightsLabels(rightsHolder, labels.date),
      classifiedAt: now,
      mirroredAt: now,
      uploadedById: user.id,
      rightsHolder,
      media: {
        create: files.map((file, position) => ({
          kind: 'FILE',
          position,
          label: file.label,
          durationSeconds: file.durationSeconds,
          sha256: file.sha256,
          sourceUrl: file.sourceUrl,
        })),
      },
    } as any,
  });
  const item = await prisma.libraryItem.update({ where: { id: created.id }, data: { permalink: libraryShareUrl(created.shortId) } });
  for (const file of files) {
    await deleteStoredUpload(file.key).catch((error) => logger.warn({ error, key: file.key }, 'Uploaded recording copy not removed'));
  }
  logger.info({ itemId: item.id, userId: user.id, tracks: files.length }, 'Private recording uploaded');
  return item;
}

export async function updateLibraryRecording(prisma: PrismaClient, user: User, id: string, input: RecordingLabels) {
  const item = await prisma.libraryItem.findUnique({ where: { id } });
  requireRecordingOwner(user, item as any);
  const labels = cleanLabels(input);
  if ((item as any).visibility !== 'PUBLIC') {
    const rightsHolder = text(input.rightsHolder ?? item!.rightsHolder, 'the rights holder', 200, false);
    return prisma.libraryItem.update({
      where: { id },
      data: { ...labels, rightsHolder, ...privateRightsLabels(rightsHolder, labels.date), classifiedAt: new Date() } as any,
    });
  }
  // The copyright choice is part of the grant and stays as uploaded.
  const isProtected = !item!.isPublicDomainWork;
  const rightsHolder = isProtected ? text(input.rightsHolder ?? item!.rightsHolder, 'the rights holder', 200, true) : null;
  const updated = await prisma.libraryItem.update({
    where: { id },
    data: {
      ...labels,
      rightsHolder,
      ...rightsLabels(isProtected ? 'PROTECTED' : 'PUBLIC_DOMAIN', rightsHolder, labels.date),
      classifiedAt: new Date(),
    } as any,
  });
  relinkLibraryWorksSoon(prisma);
  return updated;
}

// Who may delete their own recording (lib/recordingDeletion.ts: 30 days to
// restore it, then a private one is deleted for good and a published one
// leaves their account but stays in the Library): its owner - teacher
// uploads and digitised records alike - while it is still in their account.
export function canDeleteUpload(
  user: User | null | undefined,
  item: { source: string; uploadedById?: string | null; ownerRemovedAt?: Date | null },
): boolean {
  if (!user || item.source !== 'UPLOAD') return false;
  return item.uploadedById === user.id && !item.ownerRemovedAt;
}

// Admins only, at once: removes the recording from the Library and from
// every course and event that used it; restored versions go with it, and
// the stored files nothing else uses are deleted, so the space is freed.
export async function deleteLibraryRecording(prisma: PrismaClient, user: User, id: string): Promise<boolean> {
  const item = await prisma.libraryItem.findUnique({ where: { id }, select: { source: true, uploadedById: true } });
  if (!item || item.source !== 'UPLOAD') throw new GraphQLError('Recording not found.', { extensions: { code: 'NOT_FOUND' } });
  if (user.role !== 'ADMIN') {
    throw new GraphQLError('Delete your recording from My recordings - you can restore it for 30 days.', { extensions: { code: 'FORBIDDEN' } });
  }
  const hashes = await itemObjectHashes(prisma, id);
  await prisma.libraryItem.delete({ where: { id } });
  const freed = await freeUnusedObjects(prisma, hashes);
  logger.info({ itemId: id, userId: user.id, freed }, 'Library recording deleted');
  return true;
}

// The recordings a teacher or admin may choose from for a course or an
// event (canUseInTeaching): uploads first - a teacher's own plus other
// teachers' public-domain ones, an admin's every one - then the open
// Library's recordings.
// includePrivate (lesson picker only): also the caller's own private
// recordings - teacher uploads and digitised records - still in their
// account. They go into the caller's own lessons only, never on events.
export async function teachingRecordings(prisma: PrismaClient, user: User, query: string | null | undefined, limit = 20, includePrivate = false) {
  const take = Math.min(Math.max(limit, 1), 50);
  const words = (query ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  const where: any = {
    category: 'AUDIO_RECORDING',
    hiddenAt: null,
    // Never a private item (e.g. digitised records) in a lesson or event.
    visibility: 'PUBLIC',
    AND: words.map((word) => ({
      OR: ['title', 'creator', 'performers'].map((field) => ({ [field]: { contains: word, mode: 'insensitive' } })),
    })),
  };
  const open = { ...where, source: 'UPLOAD', ...(user.role === 'ADMIN' ? {} : { OR: [{ uploadedById: user.id, ownerRemovedAt: null }, { isPublicDomainWork: true }] }) };
  const { visibility: _public, ...anyVisibility } = where;
  const own = { ...anyVisibility, source: 'UPLOAD', visibility: { not: 'PUBLIC' }, uploadedById: user.id, deleteAfter: null, ownerRemovedAt: null };
  const uploads = await prisma.libraryItem.findMany({
    where: includePrivate ? { OR: [open, own] } : open,
    orderBy: { ingestedAt: 'desc' },
    take,
  });
  // Without a search, only the uploads: the open Library is too big to list.
  if (uploads.length >= take || words.length === 0) return uploads;
  const others = await prisma.libraryItem.findMany({
    where: { ...where, source: { not: 'UPLOAD' } },
    orderBy: { title: 'asc' },
    take: take - uploads.length,
  });
  return [...uploads, ...others];
}
