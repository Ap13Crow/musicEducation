import { GraphQLError } from 'graphql';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  RIGHTS_GRANT,
  canDeleteUpload,
  canUseInTeaching,
  createLibraryRecording,
  deleteLibraryRecording,
  teachingRecordings,
  updateLibraryRecording,
} from '../lib/libraryRecordings.js';
import type { GraphQLContext } from '../types.js';
import { isPrivateItem } from '../lib/libraryVisibility.js';
import { GB, itemBytes, largestPrivateRecordings, storageAccount, storageOverview } from '../lib/recordingStorage.js';
import { auditAdminChange } from '../lib/adminAudit.js';
import { decideRecordingRelease, requestRecordingRelease, withdrawRecordingRelease } from '../lib/recordingRelease.js';
import { deletedRecordings, restoreRecording, scheduleRecordingDeletion } from '../lib/recordingDeletion.js';
import { readRightsSettings, releaseLimits } from '../lib/digitisationRights.js';
import {
  STORAGE_CURRENCIES,
  STORAGE_ON_SALE_KEY,
  STORAGE_PLANS_KEY,
  StoragePlanError,
  changeStoragePlan,
  confirmStorageCheckout,
  createStorageCheckout,
  currentStorageSubscription,
  isStorageCurrency,
  localPriceCents,
  setStorageCancellation,
  storagePlanOffer,
  storagePlanSettings,
  storageSubscriptionActive,
  validateStoragePlans,
} from '../lib/storagePlans.js';
import { graceDeadline } from '../lib/storageGrace.js';
import { BACKUP_CHECK_KEY, onSaleBlockers, parseBackupCheck, storageCapacity } from '../lib/storageCapacity.js';
import { fxTable } from '../lib/fxRates.js';
import { linkToken } from '../lib/signedLinks.js';
import { getFrontendUrl } from './payments.js';

// Recordings uploaded by teachers and admins (lib/libraryRecordings.ts), and
// recordings presented on platform events. Same rule as for lessons
// (canUseInTeaching): an admin may use every recording; a teacher the open
// Library and, of the uploaded recordings, only their own.

const MAX_RECORDINGS_PER_EVENT = 12;

function notFound(message: string): never {
  throw new GraphQLError(message, { extensions: { code: 'NOT_FOUND' } });
}

async function loadEditableEvent(prisma: any, user: { id: string; role: string }, eventId: string) {
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, publisherId: true } });
  if (!event) notFound('Event not found.');
  if (user.role !== 'ADMIN' && event.publisherId !== user.id) {
    throw new GraphQLError('Access denied.', { extensions: { code: 'FORBIDDEN' } });
  }
  return event;
}

const isOwnerOrAdmin = (user: GraphQLContext['user'], item: { uploadedById?: string | null; ownerRemovedAt?: Date | null }) =>
  Boolean(user && (user.role === 'ADMIN' || (item.uploadedById && item.uploadedById === user.id && !item.ownerRemovedAt)));

type OwnedItem = { id: string; source: string; uploadedById?: string | null; visibility?: string | null; deleteAfter?: Date | null; ownerRemovedAt?: Date | null; hiddenAt?: Date | null };
const isOwner = (user: GraphQLContext['user'], item: OwnedItem) => Boolean(user && item.source === 'UPLOAD' && item.uploadedById === user.id && !item.ownerRemovedAt);

const releaseRequestResolvers = {
  async item(request: { itemId: string }, _: unknown, { prisma }: GraphQLContext) {
    return prisma.libraryItem.findUnique({ where: { id: request.itemId } });
  },
  // Admins see who asked; the owner sees their own request.
  async requester(request: { requesterId: string | null }, _: unknown, { prisma, user }: GraphQLContext) {
    if (!request.requesterId || user?.role !== 'ADMIN') return null;
    const person = await prisma.user.findUnique({ where: { id: request.requesterId }, select: { id: true, email: true, role: true, profile: { select: { displayName: true } } } });
    return person ? { id: person.id, email: person.email, role: person.role, name: person.profile?.displayName ?? null } : null;
  },
  composers: (request: { composers: unknown }) => (Array.isArray(request.composers) ? request.composers : []),
};

function badInput(message: string): never {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
}

async function storageCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof StoragePlanError) badInput(error.message);
    throw error;
  }
}

function storageCallSync<T>(call: () => T): T {
  try {
    return call();
  } catch (error) {
    if (error instanceof StoragePlanError) badInput(error.message);
    throw error;
  }
}

// My recordings: the space, the plan, a grace period under way, the ZIP.
async function presentStorage(prisma: GraphQLContext['prisma'], user: { id: string; role: string }) {
  const [account, row, largest] = await Promise.all([
    storageAccount(prisma, user),
    currentStorageSubscription(prisma, user.id),
    largestPrivateRecordings(prisma, user.id),
  ]);
  const fresh: any = row ? await (prisma as any).storageSubscription.findUnique({ where: { userId: user.id } }) : null;
  const overBytes = account.limitBytes === null ? 0 : account.usedBytes - account.limitBytes;
  return {
    usedBytes: account.usedBytes,
    limitBytes: account.limitBytes,
    freeBytes: account.freeBytes,
    bonusBytes: account.bonusBytes,
    planBytes: account.planBytes,
    largest,
    plan: row
      ? {
          plan: row.plan,
          gigabytes: Number(row.bytes) / GB,
          currency: row.currency,
          amountCents: row.amountCents,
          status: row.status,
          active: storageSubscriptionActive(row),
          currentPeriodEnd: row.currentPeriodEnd.toISOString(),
          cancelAtPeriodEnd: row.cancelAtPeriodEnd,
        }
      : null,
    grace: fresh?.overQuotaSince && overBytes > 0
      ? { overQuotaSince: fresh.overQuotaSince.toISOString(), deleteOn: graceDeadline(fresh.overQuotaSince).toISOString(), overBytes }
      : null,
    zipUrl: account.counted.size > 0 ? `/api/library/recordings/${encodeURIComponent(user.id)}/private.zip?t=${linkToken('recordings-zip', user.id)}` : null,
  };
}

async function presentAdminPlans(prisma: GraphQLContext['prisma']) {
  const [{ plans, onSale }, table] = await Promise.all([storagePlanSettings(prisma), fxTable()]);
  return {
    onSale,
    plans: plans.map((plan) => ({
      ...plan,
      prices: STORAGE_CURRENCIES.map((currency) => ({ currency, amountCents: localPriceCents(plan.priceChf, currency, table) })),
    })),
  };
}

export const libraryRecordingResolvers = {
  LibraryItem: {
    async uploadedBy(item: { uploadedById?: string | null; ownerRemovedAt?: Date | null }, _: unknown, { prisma }: GraphQLContext) {
      // Removed from the uploader's account: no longer shown as theirs.
      if (!item.uploadedById || item.ownerRemovedAt) return null;
      const user = await prisma.user.findUnique({
        where: { id: item.uploadedById },
        select: { id: true, email: true, profile: { select: { displayName: true } } },
      });
      if (!user) return null;
      // Never the email address - it is a public page.
      return { id: user.id, name: user.profile?.displayName || 'A mymusic.coach teacher' };
    },
    // A private item goes into the owner's own lessons only (step 4), never
    // into an event or another teacher's course.
    canUseInTeaching: (item: OwnedItem & { visibility?: string | null; isPublicDomainWork?: boolean | null }, _: unknown, { user }: GraphQLContext) =>
      isPrivateItem(item)
        ? Boolean(user && ['TEACHER', 'ADMIN'].includes(user.role) && item.uploadedById === user.id && !item.deleteAfter && !(item as any).ownerRemovedAt)
        : canUseInTeaching(user, item),
    // Owner and admins: in how many lessons the recording is used (shown
    // before deleting it).
    lessonUseCount: (item: OwnedItem, _: unknown, { prisma, user }: GraphQLContext) =>
      isOwnerOrAdmin(user, item) ? prisma.lessonLibraryReference.count({ where: { itemId: (item as any).id } }) : null,
    canEditRecording: (item: OwnedItem, _: unknown, { user }: GraphQLContext) =>
      item.source === 'UPLOAD' && (user?.role === 'ADMIN' || (isOwner(user, item) && !item.deleteAfter)),
    // The owner, while it is in their account (30 days to restore).
    canDeleteRecording: (item: OwnedItem, _: unknown, { user }: GraphQLContext) => canDeleteUpload(user, item),
    // Owner and admins: when a deleted recording goes for good.
    deleteAfter: (item: OwnedItem, _: unknown, { user }: GraphQLContext) =>
      isOwnerOrAdmin(user, item) ? item.deleteAfter ?? null : null,
    // The owner may ask to publish a private recording of theirs.
    canRequestRelease: (item: OwnedItem, _: unknown, { user }: GraphQLContext) =>
      isOwner(user, item) && item.visibility === 'PRIVATE' && !item.deleteAfter && !item.hiddenAt,
    // Owner and admins: the latest request to publish it.
    async releaseRequest(item: OwnedItem, _: unknown, { prisma, user }: GraphQLContext) {
      if (item.source !== 'UPLOAD' || !isOwnerOrAdmin(user, item)) return null;
      return (prisma as any).libraryReleaseRequest.findFirst({ where: { itemId: item.id }, orderBy: { createdAt: 'desc' } });
    },
    // Size of the recording's own files (uploader and admins only).
    async storageBytes(item: { id: string; source: string; uploadedById?: string | null }, _: unknown, { prisma, user }: GraphQLContext) {
      if (item.source !== 'UPLOAD' || !isOwnerOrAdmin(user, item)) return null;
      return (await itemBytes(prisma, [item.id])).get(item.id) ?? 0;
    },
    rightsGrant: (item: { rightsGrant?: string | null; uploadedById?: string | null }, _: unknown, { user }: GraphQLContext) =>
      isOwnerOrAdmin(user, item) ? item.rightsGrant ?? null : null,
    rightsGrantedAt: (item: { rightsGrantedAt?: Date | null; uploadedById?: string | null }, _: unknown, { user }: GraphQLContext) =>
      isOwnerOrAdmin(user, item) ? item.rightsGrantedAt ?? null : null,
  },

  LibraryReleaseRequest: releaseRequestResolvers,

  Event: {
    async recordings(event: { id: string }, _: unknown, { prisma }: GraphQLContext) {
      return prisma.eventRecording.findMany({
        where: { eventId: event.id, item: { hiddenAt: null, visibility: 'PUBLIC' } },
        include: { item: true },
        orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
      });
    },
  },

  Query: {
    // The teacher's (or admin's) own recordings - never anybody else's, and
    // never the private recordings of a digitisation order (those are in
    // the customer's Library > My recordings, linked to the order).
    async myLibraryRecordings(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return prisma.libraryItem.findMany({
        // Deleted ones are listed separately (myDeletedRecordings).
        where: { source: 'UPLOAD', uploadedById: user!.id, digitisationOrderId: null, deleteAfter: null, ownerRemovedAt: null } as any,
        orderBy: { ingestedAt: 'desc' },
        take: 500,
      });
    },
    async teachingRecordings(_: unknown, { query, limit, includePrivate }: { query?: string | null; limit?: number | null; includePrivate?: boolean | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return teachingRecordings(prisma, user!, query, limit ?? 20, Boolean(includePrivate));
    },
    // ADMIN: disk, space promised and used, backup check (step 5).
    async recordingStorageCapacity(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const capacity = await storageCapacity(prisma as any);
      return { ...capacity, onSaleBlockers: onSaleBlockers(capacity) };
    },
    libraryRecordingRightsGrant: () => RIGHTS_GRANT,
    // Any signed-in owner (teacher uploads, digitised records): recordings
    // they deleted, restorable until deleteAfter.
    async myDeletedRecordings(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      return deletedRecordings(prisma, user!);
    },
    // What the publish form checks as you type (the server checks again).
    async recordingReleaseRules(_: unknown, __: unknown, { prisma }: GraphQLContext) {
      const limits = releaseLimits(await readRightsSettings(prisma as any));
      return { ...limits, rightsGrant: RIGHTS_GRANT };
    },
    async adminRecordingReleaseRequests(_: unknown, { status }: { status?: string | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const wanted = ['PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN'].includes(String(status)) ? String(status) : 'PENDING';
      return (prisma as any).libraryReleaseRequest.findMany({
        where: { status: wanted },
        orderBy: { createdAt: wanted === 'PENDING' ? 'asc' : 'desc' },
        take: 200,
      });
    },
    // The caller's recording space: used by private and pending uploads.
    async myRecordingStorage(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return presentStorage(prisma, user!);
    },
    async storagePlanOffer(_: unknown, { currency }: { currency: string }, { prisma }: GraphQLContext) {
      const wanted = String(currency).toUpperCase();
      if (!isStorageCurrency(wanted)) badInput(`Currency must be one of ${STORAGE_CURRENCIES.join(', ')}.`);
      return storagePlanOffer(prisma, wanted as any);
    },
    async adminStoragePlans(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return presentAdminPlans(prisma);
    },
    async adminRecordingStorage(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return storageOverview(prisma);
    },
  },

  Mutation: {
    async startStoragePlanCheckout(_: unknown, { planId, currency }: { planId: string; currency: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER');
      const wanted = String(currency).toUpperCase();
      if (!isStorageCurrency(wanted)) badInput(`Currency must be one of ${STORAGE_CURRENCIES.join(', ')}.`);
      const account = await prisma.user.findUnique({ where: { id: user!.id }, select: { email: true } });
      return storageCall(() => createStorageCheckout(prisma, { id: user!.id, role: user!.role, email: account?.email }, String(planId), wanted as any, getFrontendUrl()));
    },
    async confirmStoragePlanCheckout(_: unknown, { sessionId }: { sessionId: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER');
      await storageCall(() => confirmStorageCheckout(prisma, user!.id, String(sessionId)));
      return presentStorage(prisma, user!);
    },
    async changeStoragePlan(_: unknown, { planId }: { planId: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER');
      const account = await storageAccount(prisma, user!);
      await storageCall(() => changeStoragePlan(prisma, user!.id, String(planId), account.usedBytes, account.freeBytes + account.bonusBytes));
      return presentStorage(prisma, user!);
    },
    async setStoragePlanAutoRenew(_: unknown, { autoRenew }: { autoRenew: boolean }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER');
      await storageCall(() => setStorageCancellation(prisma, user!.id, !autoRenew));
      return presentStorage(prisma, user!);
    },
    async updateStoragePlans(_: unknown, { plans, onSale }: { plans: unknown; onSale: boolean }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const validated = storageCallSync(() => validateStoragePlans(plans));
      const before = await storagePlanSettings(prisma);
      // On sale only with a verified off-site backup and room on the disk.
      if (onSale && !before.onSale) {
        const blockers = onSaleBlockers(await storageCapacity(prisma as any));
        if (blockers.length) throw new GraphQLError(blockers.join(' '), { extensions: { code: 'BAD_USER_INPUT' } });
      }
      await prisma.$transaction([
        prisma.adminSetting.upsert({ where: { key: STORAGE_PLANS_KEY }, create: { key: STORAGE_PLANS_KEY, value: JSON.stringify(validated) }, update: { value: JSON.stringify(validated) } }),
        prisma.adminSetting.upsert({ where: { key: STORAGE_ON_SALE_KEY }, create: { key: STORAGE_ON_SALE_KEY, value: String(Boolean(onSale)) }, update: { value: String(Boolean(onSale)) } }),
      ]);
      await auditAdminChange(prisma as any, user!.id, { area: 'recordings', action: 'set-storage-plans', target: STORAGE_PLANS_KEY, before, after: { plans: validated, onSale: Boolean(onSale) } });
      return presentAdminPlans(prisma);
    },
    // The operator's record of a verified off-site backup of the private
    // recordings: where it is and which file was restored as the test.
    async recordStorageBackupCheck(_: unknown, { location, restoredFile, note }: { location: string; restoredFile: string; note?: string | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const clean = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
      const check = { checkedAt: new Date().toISOString(), location: clean(location, 300), restoredFile: clean(restoredFile, 300), note: clean(note, 1000) || null, checkedBy: user!.id };
      if (!check.location) throw new GraphQLError('Say where the off-site backup is (provider, bucket or host).', { extensions: { code: 'BAD_USER_INPUT' } });
      if (!check.restoredFile) throw new GraphQLError('Name the recording file you restored from the backup as the test.', { extensions: { code: 'BAD_USER_INPUT' } });
      const before = parseBackupCheck((await prisma.adminSetting.findUnique({ where: { key: BACKUP_CHECK_KEY } }))?.value);
      await prisma.adminSetting.upsert({ where: { key: BACKUP_CHECK_KEY }, create: { key: BACKUP_CHECK_KEY, value: JSON.stringify(check) }, update: { value: JSON.stringify(check) } });
      await auditAdminChange(prisma as any, user!.id, { area: 'recordings', action: 'record-backup-check', target: BACKUP_CHECK_KEY, before, after: check });
      const capacity = await storageCapacity(prisma as any);
      return { ...capacity, onSaleBlockers: onSaleBlockers(capacity) };
    },
    // Extra space for one teacher, in GB (0 removes it), with a note.
    async setRecordingStorageBonus(_: unknown, { userId, gigabytes, note }: { userId: string; gigabytes: number; note?: string | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      if (!Number.isFinite(gigabytes) || gigabytes < 0 || gigabytes > 10_000) {
        throw new GraphQLError('Give the extra space in GB, between 0 and 10,000.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      const target = await prisma.user.findUnique({ where: { id: String(userId) }, select: { id: true } });
      if (!target) notFound('User not found.');
      const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 300) : null;
      const before = await (prisma as any).userStorageBonus.findUnique({ where: { userId: target!.id } });
      const bytes = BigInt(Math.round(gigabytes * GB));
      if (bytes === 0n) await (prisma as any).userStorageBonus.deleteMany({ where: { userId: target!.id } });
      else {
        await (prisma as any).userStorageBonus.upsert({
          where: { userId: target!.id },
          create: { userId: target!.id, bytes, note: cleanNote, setById: user!.id },
          update: { bytes, note: cleanNote, setById: user!.id },
        });
      }
      await auditAdminChange(prisma as any, user!.id, {
        area: 'recordings',
        action: 'set-storage-bonus',
        target: target!.id,
        before: before ? { gigabytes: Number(before.bytes) / GB, note: before.note } : null,
        after: { gigabytes, note: cleanNote },
      });
      return (await storageOverview(prisma)).find((row) => row.userId === target!.id) ?? null;
    },
    async createLibraryRecording(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return createLibraryRecording(prisma, user!, input);
    },
    async updateLibraryRecording(_: unknown, { id, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return updateLibraryRecording(prisma, user!, id, input);
    },
    // Admins: delete at once.
    async deleteLibraryRecording(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return deleteLibraryRecording(prisma, user!, id);
    },
    // The owner (any role): deleted for good in 30 days, restorable until then.
    async deleteMyRecording(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      return scheduleRecordingDeletion(prisma, user!, id);
    },
    async restoreMyRecording(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      return restoreRecording(prisma, user!, id);
    },
    async requestRecordingRelease(_: unknown, { itemId, input }: { itemId: string; input: any }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      return requestRecordingRelease(prisma, user!, itemId, input ?? {});
    },
    async withdrawRecordingRelease(_: unknown, { itemId }: { itemId: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      return withdrawRecordingRelease(prisma, user!, itemId);
    },
    async decideRecordingRelease(_: unknown, { id, approve, reason }: { id: string; approve: boolean; reason?: string | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const decided = await decideRecordingRelease(prisma, user!, id, approve, reason);
      await auditAdminChange(prisma as any, user!.id, {
        area: 'recordings',
        action: approve ? 'approve-release' : 'reject-release',
        target: decided.itemId,
        before: { status: 'PENDING' },
        after: { status: decided.status, reason: decided.reason },
      });
      return decided;
    },

    async addEventRecording(_: unknown, { eventId, itemId }: { eventId: string; itemId: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      requireRole(user, 'TEACHER', 'ADMIN');
      await loadEditableEvent(prisma, user, eventId);
      const item = await prisma.libraryItem.findUnique({
        where: { id: itemId },
        select: { id: true, source: true, uploadedById: true, isPublicDomainWork: true, category: true, hiddenAt: true, visibility: true },
      });
      if (!item || item.hiddenAt || isPrivateItem(item) || item.category !== 'AUDIO_RECORDING') notFound('Recording not found.');
      if (!canUseInTeaching(user, item)) {
        throw new GraphQLError('This recording is under another teacher’s copyright - you can listen to it and share its link, but not present it on your event.', { extensions: { code: 'FORBIDDEN' } });
      }
      const existing = await prisma.eventRecording.findUnique({ where: { eventId_itemId: { eventId, itemId } }, include: { item: true } });
      if (existing) return existing;
      const count = await prisma.eventRecording.count({ where: { eventId } });
      if (count >= MAX_RECORDINGS_PER_EVENT) {
        throw new GraphQLError(`An event can present at most ${MAX_RECORDINGS_PER_EVENT} recordings.`, { extensions: { code: 'BAD_USER_INPUT' } });
      }
      return prisma.eventRecording.create({ data: { eventId, itemId, order: count }, include: { item: true } });
    },

    async removeEventRecording(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      requireRole(user, 'TEACHER', 'ADMIN');
      const recording = await prisma.eventRecording.findUnique({ where: { id }, select: { eventId: true } });
      if (!recording) return true;
      await loadEditableEvent(prisma, user, recording.eventId);
      await prisma.eventRecording.delete({ where: { id } });
      return true;
    },
  },
};
