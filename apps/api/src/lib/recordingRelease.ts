import { GraphQLError } from 'graphql';
import type { PrismaClient } from '@my-music-coach/database';
import { checkRelease, readRightsSettings, type ReleaseBasis, type ReleaseComposer } from './digitisationRights.js';
import { RIGHTS_GRANT, RIGHTS_GRANT_VERSION, rightsLabels, type RecordingCopyright } from './libraryRecordings.js';
import { relinkLibraryWorksSoon } from './libraryWorkLinks.js';
import { LIBRARY_MAIL_USER_SELECT, queueReleaseDecisionMail } from './libraryMail.js';
import { logger } from '../utils/logger.js';

// Publishing a private recording in the public Library
// (docs/plans/teacher-recordings.md step 2 = digitisation slice 6).
//  - The owner says whose recording it is (own / historic, with the year
//    and the composers), passes the copyright rule (digitisationRights.ts),
//    picks keep-copyright or public domain and accepts the rights grant.
//  - The recording becomes RELEASE_PENDING (it keeps taking space) and an
//    admin approves or rejects it with a reason; the owner gets an e-mail
//    either way. Admins publish their own recordings directly.
//  - Approved, it is PUBLIC under the grant stored with the request; the
//    owner can no longer unpublish it (they can remove it from their
//    account - lib/recordingDeletion.ts - but it stays in the Library).

type User = { id: string; role: string };

export interface ReleaseInput {
  basis?: ReleaseBasis | null;
  firstPublishedYear?: number | null;
  composers?: Array<{ name?: string | null; deathYear?: number | null; traditional?: boolean | null }> | null;
  copyright?: RecordingCopyright | null;
  rightsHolder?: string | null;
  rightsConfirmed?: boolean | null;
}

export type CleanRelease = {
  basis: ReleaseBasis;
  firstPublishedYear: number | null;
  composers: ReleaseComposer[];
  copyright: RecordingCopyright;
  rightsHolder: string | null;
};

function badInput(message: string): never {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
}
function notFound(): never {
  throw new GraphQLError('Recording not found.', { extensions: { code: 'NOT_FOUND' } });
}

// The owner's statement, checked against the copyright rule. Throws with
// the rule's reason ("Recordings first published after 1925 ...").
export async function checkReleaseInput(prisma: PrismaClient, input: ReleaseInput): Promise<CleanRelease> {
  const basis = input.basis ?? 'OWN';
  if (basis !== 'OWN' && basis !== 'HISTORIC') badInput('Say whose recording it is.');
  const composers: ReleaseComposer[] = (Array.isArray(input.composers) ? input.composers : []).slice(0, 12).map((composer) => ({
    name: typeof composer?.name === 'string' ? composer.name.trim().slice(0, 200) : '',
    deathYear: Number.isInteger(composer?.deathYear) ? composer!.deathYear! : null,
    traditional: composer?.traditional === true,
  }));
  const firstPublishedYear = Number.isInteger(input.firstPublishedYear) ? input.firstPublishedYear! : null;
  const check = checkRelease({ basis, firstPublishedYear, composers }, await readRightsSettings(prisma as any));
  if (!check.ok) badInput(check.reason);
  const copyright: RecordingCopyright = input.copyright === 'PUBLIC_DOMAIN' ? 'PUBLIC_DOMAIN' : 'PROTECTED';
  const holder = typeof input.rightsHolder === 'string' ? input.rightsHolder.trim().replace(/\s+/g, ' ') : '';
  if (copyright === 'PROTECTED' && !holder) badInput('Please fill in the rights holder.');
  if (holder.length > 200) badInput('Keep the rights holder under 200 characters.');
  if (input.rightsConfirmed !== true) badInput('Please confirm the rights grant.');
  return {
    basis,
    firstPublishedYear: basis === 'HISTORIC' ? firstPublishedYear : null,
    composers: basis === 'HISTORIC' ? composers.filter((composer) => composer.name || composer.traditional) : [],
    copyright,
    rightsHolder: copyright === 'PROTECTED' ? holder : null,
  };
}

// Makes the item public under the request's grant.
async function publish(tx: any, item: { id: string; date: string | null }, request: { copyright: string; rightsHolder: string | null; rightsGrant: string; rightsGrantedAt: Date }) {
  const copyright = request.copyright as RecordingCopyright;
  return tx.libraryItem.update({
    where: { id: item.id },
    data: {
      visibility: 'PUBLIC',
      isPublicDomainWork: copyright === 'PUBLIC_DOMAIN',
      rightsHolder: request.rightsHolder,
      ...rightsLabels(copyright, request.rightsHolder, item.date),
      rightsGrant: request.rightsGrant,
      rightsGrantedAt: request.rightsGrantedAt,
    },
  });
}

// Creates the request for a private item the caller owns (in a
// transaction the caller may pass, e.g. right after uploading).
export async function createReleaseRequest(tx: any, user: User, item: { id: string; date: string | null }, release: CleanRelease) {
  const grantedAt = new Date();
  const isAdmin = user.role === 'ADMIN';
  const request = await tx.libraryReleaseRequest.create({
    data: {
      itemId: item.id,
      requesterId: user.id,
      status: isAdmin ? 'APPROVED' : 'PENDING',
      basis: release.basis,
      firstPublishedYear: release.firstPublishedYear,
      composers: release.composers as any,
      copyright: release.copyright,
      rightsHolder: release.rightsHolder,
      rightsGrant: `[${RIGHTS_GRANT_VERSION}] ${RIGHTS_GRANT}`,
      rightsGrantedAt: grantedAt,
      ...(isAdmin ? { decidedById: user.id, decidedAt: grantedAt } : {}),
    },
  });
  if (isAdmin) return publish(tx, item, request);
  return tx.libraryItem.update({ where: { id: item.id }, data: { visibility: 'RELEASE_PENDING' } });
}

export async function requestRecordingRelease(prisma: PrismaClient, user: User, itemId: string, input: ReleaseInput) {
  const item: any = await prisma.libraryItem.findUnique({ where: { id: itemId } });
  if (!item || item.source !== 'UPLOAD' || item.uploadedById !== user.id || item.ownerRemovedAt) notFound();
  if (item.visibility === 'PUBLIC') badInput('This recording is already in the Library.');
  if (item.visibility === 'RELEASE_PENDING') badInput('This recording is already waiting for approval.');
  if (item.deleteAfter) badInput('Restore this recording before publishing it.');
  if (item.hiddenAt) badInput('An admin has hidden this recording; it cannot be published.');
  const release = await checkReleaseInput(prisma, input);
  const updated = await prisma.$transaction((tx) => createReleaseRequest(tx, user, item, release));
  if (updated.visibility === 'PUBLIC') relinkLibraryWorksSoon(prisma);
  logger.info({ itemId, userId: user.id, basis: release.basis, direct: updated.visibility === 'PUBLIC' }, 'Recording release requested');
  return updated;
}

// The owner takes a pending request back: the recording is private again.
export async function withdrawRecordingRelease(prisma: PrismaClient, user: User, itemId: string) {
  const item: any = await prisma.libraryItem.findUnique({ where: { id: itemId } });
  if (!item || item.source !== 'UPLOAD' || item.uploadedById !== user.id) notFound();
  if (item.visibility !== 'RELEASE_PENDING') return item;
  return prisma.$transaction(async (tx: any) => {
    await tx.libraryReleaseRequest.updateMany({ where: { itemId, status: 'PENDING' }, data: { status: 'WITHDRAWN', decidedAt: new Date() } });
    return tx.libraryItem.update({ where: { id: itemId }, data: { visibility: 'PRIVATE' } });
  });
}

// Admins: approve (the recording goes public) or reject with a reason (it
// stays private). The owner is e-mailed either way.
export async function decideRecordingRelease(prisma: PrismaClient, admin: User, requestId: string, approve: boolean, reason: string | null | undefined) {
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (!approve && cleanReason.length < 3) badInput('Give the reason - the owner will read it.');
  if (cleanReason.length > 1000) badInput('Keep the reason under 1,000 characters.');
  const result = await prisma.$transaction(async (tx: any) => {
    const request = await tx.libraryReleaseRequest.findUnique({
      where: { id: requestId },
      include: { item: true, requester: { select: { ...LIBRARY_MAIL_USER_SELECT, role: true } } },
    });
    if (!request) throw new GraphQLError('Request not found.', { extensions: { code: 'NOT_FOUND' } });
    if (request.status !== 'PENDING') badInput('This request has already been decided or withdrawn.');
    const now = new Date();
    const decided = await tx.libraryReleaseRequest.update({
      where: { id: requestId },
      data: { status: approve ? 'APPROVED' : 'REJECTED', reason: cleanReason || null, decidedById: admin.id, decidedAt: now },
    });
    if (approve) await publish(tx, request.item, request);
    else await tx.libraryItem.update({ where: { id: request.itemId }, data: { visibility: 'PRIVATE' } });
    await queueReleaseDecisionMail(tx, {
      user: request.requester,
      role: request.requester?.role,
      itemId: request.itemId,
      title: request.item.title,
      approved: approve,
      reason: cleanReason || null,
    });
    return decided;
  });
  if (approve) relinkLibraryWorksSoon(prisma);
  logger.info({ requestId, adminId: admin.id, approve }, 'Recording release decided');
  return result;
}
