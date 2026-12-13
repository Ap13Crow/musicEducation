import { GraphQLError } from 'graphql';
import {
  ingestLibraryTopic,
  acquireLibraryIngestLock,
  releaseLibraryIngestLock,
} from '@my-music-coach/bnf-gallica';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { ingestOpenScoreCorpus } from '../lib/openscore.js';
import { ARCHIVE_DOWNLOAD_PREFIX } from '../lib/openSources.js';
import { LIBRARY_IMPORT_SOURCES, getLibraryImportStatus, requestLibraryImport, startLibraryImport } from '../lib/libraryImports.js';
import { importSelection, searchImportSources } from '../lib/libraryImportSearch.js';
import { searchLibrary } from '../lib/librarySearch.js';
import { libraryMediaStoreConfigured } from '../lib/libraryMediaStore.js';
import { SHORT_ID_PATTERN, libraryShareUrl } from '../lib/libraryLinks.js';
import { relinkLibraryWorksSoon } from '../lib/libraryWorkLinks.js';
import { PUBLIC_ITEM_WHERE, canViewItem, isPrivateItem, itemMediaUrl } from '../lib/libraryVisibility.js';
import { STATUS_LABELS } from '../lib/digitisationOrders.js';
import type { GraphQLContext } from '../types.js';

// Library - public, no-login browsing of the persisted LibraryItem catalogue
// (apps/worker/src/jobs/bnf-library-ingest.ts fills it on a schedule). See
// docs/integration-architecture.md and resolvers/bnf.ts for the
// teacher/admin-only course-integration and licensing side of this feature.

const CATEGORIES = ['SHEET_MUSIC', 'AUDIO_RECORDING', 'BOOK', 'OTHER'] as const;

function csvField(value: string | null | undefined): string {
  const text = value ?? '';
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// One OpenScore import at a time per API process - it's an admin button,
// and a double click shouldn't run two 1,400-row upsert passes side by side.
const OPENSCORE_CORPORA = ['LIEDER', 'STRING_QUARTETS'] as const;
let openScoreIngestRunning = false;

// The three restored versions of one side (position = index in
// LibraryItem.files, or a Gallica track's page number), or null until all
// three exist. Served by index.ts's /library/items/:id/files/:n/<level>.mp3.
// A non-public item's URLs carry a media signature (lib/libraryVisibility.ts).
export async function restoredVersions(prisma: any, itemId: string, position: number, profile: string | null, visibility?: string | null) {
  const rows = await prisma.libraryAudioRestoration.findMany({ where: { itemId, fileIndex: position }, select: { level: true } });
  const levels = new Set(rows.map((row: { level: string }) => row.level));
  if (!['MILD', 'MEDIUM', 'STRONG'].every((level) => levels.has(level))) return null;
  const base = `/api/library/items/${itemId}/files/${position}`;
  const url = (level: string) => itemMediaUrl({ id: itemId, visibility }, `${base}/${level}.mp3`);
  return { mild: url('mild'), medium: url('medium'), strong: url('strong'), profile: profile === 'MODERN' ? 'MODERN' : 'HISTORIC' };
}

export const libraryResolvers = {
  // Restored versions of a side or track (lib/audioRestoration.ts) - null
  // until all three are rendered, so the player never offers a version that
  // 404s.
  LibraryFile: {
    async restored(
      file: { itemId?: string; index?: number; contentType: string; restoreProfile?: string | null; visibility?: string | null },
      _: unknown,
      { prisma }: GraphQLContext,
    ) {
      if (!file.itemId || file.index == null || !file.contentType.startsWith('audio/')) return null;
      return restoredVersions(prisma, file.itemId, file.index, file.restoreProfile ?? null, file.visibility);
    },
  },

  LibraryItem: {
    shareUrl: (item: { shortId: string }) => libraryShareUrl(item.shortId),
    visibility: (item: { visibility?: string | null }) => item.visibility ?? 'PUBLIC',
    // The order a digitised recording was made for - its owner and admins
    // only, so the order number never shows to anyone else.
    async fromOrder(item: { digitisationOrderId?: string | null; uploadedById?: string | null }, _: unknown, { prisma, user }: GraphQLContext) {
      if (!item.digitisationOrderId || !user) return null;
      if (user.role !== 'ADMIN' && item.uploadedById !== user.id) return null;
      const order = await prisma.digitisationOrder.findUnique({ where: { id: item.digitisationOrderId }, select: { number: true, status: true, userId: true } });
      if (!order || (user.role !== 'ADMIN' && order.userId !== user.id)) return null;
      return { number: order.number, statusLabel: (STATUS_LABELS as Record<string, string>)[order.status] ?? order.status };
    },
    // True for the viewer who owns a non-public item (e.g. their digitised
    // records); public items are nobody's to manage here.
    isMine: (item: { uploadedById?: string | null }, _: unknown, { user }: GraphQLContext) =>
      Boolean(user?.id && item.uploadedById === user.id),
    // Our own thumbnail route needs the media signature on a non-public item.
    thumbnailUrl: (item: { id: string; visibility?: string | null; thumbnailUrl?: string | null }) =>
      itemMediaUrl(item, item.thumbnailUrl ?? null),
    // The same work in the other form (lib/libraryWorkLinks.ts): a
    // recording's scores, a score's recordings. Rejected links and hidden
    // items never show.
    async sameWorkScores(item: { id: string; category: string }, _: unknown, { prisma }: GraphQLContext) {
      if (item.category !== 'AUDIO_RECORDING') return [];
      const links = await prisma.libraryWorkLink.findMany({
        where: { recordingId: item.id, rejectedAt: null, score: PUBLIC_ITEM_WHERE },
        include: { score: true },
        orderBy: [{ method: 'asc' }, { createdAt: 'asc' }],
        take: 8,
      });
      return links.map((link: any) => link.score);
    },
    async sameWorkRecordings(item: { id: string; category: string }, _: unknown, { prisma }: GraphQLContext) {
      if (item.category !== 'SHEET_MUSIC') return [];
      const links = await prisma.libraryWorkLink.findMany({
        where: { scoreId: item.id, rejectedAt: null, recording: PUBLIC_ITEM_WHERE },
        include: { recording: true },
        orderBy: [{ method: 'asc' }, { createdAt: 'asc' }],
        take: 8,
      });
      return links.map((link: any) => link.recording);
    },
    availableHere: (item: { source: string; mirroredAt?: Date | null }) =>
      !['BNF', 'DNB', 'EUROPEANA'].includes(item.source) || Boolean(item.mirroredAt),
    // Same-origin route (apps/web proxies /api/library/* to apps/api's
    // /library/*), so the browser never fetches the upstream file itself.
    scoreUrl: (item: { id: string; visibility?: string | null; musicXmlSourceUrl?: string | null }) =>
      itemMediaUrl(item, item.musicXmlSourceUrl ? `/api/library/items/${item.id}/score.mxl` : null),
    // Gallica page scans / tracks (served by index.ts's /library/items/:id/*
    // routes) - only once the operator has enabled BnF library media.
    // Gallica's own embeddable player (the "share > embed" iframe BnF offers on
    // every document): content stays on gallica.bnf.fr in BnF's player with
    // its credit, loaded by the visitor's browser - so no rehosting, no
    // licence flag, and no load on our IP's Gallica rate limit.
    embedUrl: (item: { source: string; ark: string }) =>
      item.source === 'BNF' && /^[a-z0-9]+$/i.test(item.ark) ? `https://gallica.bnf.fr/ark:/12148/${item.ark}/f1.media.mini` : null,
    // PDFs go through our cached same-origin route; archive.org audio is
    // streamed straight from the Internet Archive (public domain, built for
    // direct range-request streaming - no reason to relay MBs through us).
    // Once the item has a local copy (lib/libraryMirror.ts) every file is
    // served from our own store.
    files: (item: { id: string; shortId: string; files?: unknown; mirroredAt?: Date | null; restoreProfile?: string | null; visibility?: string | null }) =>
      (Array.isArray(item.files) ? item.files : []).flatMap((file: any, index: number) => {
        const contentType = String(file?.contentType ?? 'application/pdf');
        const audio = contentType.startsWith('audio/');
        const direct = audio && String(file?.sourceUrl ?? '').startsWith(ARCHIVE_DOWNLOAD_PREFIX);
        // Other hosts' audio (Europeana) plays only from our own copy.
        if (audio && !item.mirroredAt && !direct) return [];
        const url = audio && item.mirroredAt
          ? `/api/library/items/${item.id}/files/${index}.audio`
          : direct ? file.sourceUrl : `/api/library/items/${item.id}/files/${index}.pdf`;
        return [{
          label: String(file?.label ?? `File ${index + 1}`),
          url: itemMediaUrl(item, url),
          contentType,
          durationSeconds: Number.isFinite(file?.durationSeconds) ? file.durationSeconds : null,
          shareUrl: libraryShareUrl(item.shortId, index + 1),
          // For LibraryFile.restored - not part of the schema.
          itemId: item.id,
          index,
          restoreProfile: item.restoreProfile ?? null,
          visibility: item.visibility ?? 'PUBLIC',
        }];
      }),
    // Only from our local copy: our server never fetches Gallica for a
    // visitor (Gallica blocks IPs that send unattended bursts). Until the
    // copy exists the viewer loads Gallica in the visitor's browser.
    pagesUrl: (item: { id: string; source: string; mirroredAt?: Date | null; visibility?: string | null }) =>
      itemMediaUrl(item, item.source === 'BNF' && item.mirroredAt ? `/api/library/items/${item.id}/pages.json` : null),
  },

  Query: {
    async libraryItems(_: unknown, { filter, page = 1, limit = 20 }: any, { prisma }: GraphQLContext) {
      const where: any = { ...PUBLIC_ITEM_WHERE };
      if (filter?.category) where.category = filter.category;
      if (filter?.query) {
        where.OR = [
          { title: { contains: filter.query, mode: 'insensitive' } },
          { creator: { contains: filter.query, mode: 'insensitive' } },
        ];
      }

      const skip = (page - 1) * limit;
      const [nodes, totalCount] = await Promise.all([
        prisma.libraryItem.findMany({ where, skip, take: limit, orderBy: { ingestedAt: 'desc' } }),
        prisma.libraryItem.count({ where }),
      ]);
      return { nodes, pageInfo: { hasNextPage: skip + nodes.length < totalCount, hasPreviousPage: page > 1, totalCount } };
    },

    // The viewer's own non-public items (e.g. their digitised records),
    // newest first - the "My recordings" view of /library.
    async myPrivateLibraryItems(_: unknown, { page = 1, limit = 24, orderNumber }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const take = Math.min(Math.max(Math.trunc(limit) || 24, 1), 100);
      const safePage = Math.max(Math.trunc(page) || 1, 1);
      const skip = (safePage - 1) * take;
      // Only the viewer's own: their uploads and the recordings of their own
      // digitisation orders (both carry uploadedById = the viewer).
      // Deleted ones are listed separately (myDeletedRecordings).
      const where = { uploadedById: user.id, hiddenAt: null, visibility: { not: 'PUBLIC' }, deleteAfter: null, ownerRemovedAt: null } as any;
      if (orderNumber) {
        const order = await prisma.digitisationOrder.findFirst({
          where: { number: String(orderNumber).trim().toUpperCase(), userId: user.id },
          select: { id: true },
        });
        if (!order) return { nodes: [], pageInfo: { hasNextPage: false, hasPreviousPage: false, totalCount: 0 } };
        where.digitisationOrderId = order.id;
      }
      const [nodes, totalCount] = await Promise.all([
        prisma.libraryItem.findMany({ where, skip, take, orderBy: { ingestedAt: 'desc' } }),
        prisma.libraryItem.count({ where }),
      ]);
      return { nodes, pageInfo: { hasNextPage: skip + nodes.length < totalCount, hasPreviousPage: safePage > 1, totalCount } };
    },

    async searchLibrary(_: unknown, { input }: any, { prisma }: GraphQLContext) {
      const result = await searchLibrary(prisma, input ?? {});
      const items = result.ids.length ? await prisma.libraryItem.findMany({ where: { id: { in: result.ids } } }) : [];
      const byId = new Map(items.map((item: any) => [item.id, item]));
      return {
        nodes: result.ids.map((id) => byId.get(id)).filter(Boolean),
        totalCount: result.totalCount,
        page: result.page,
        limit: result.limit,
        hasNextPage: result.page * result.limit < result.totalCount,
        fuzzy: result.fuzzy,
        suggestion: result.suggestion,
        facets: result.facets,
      };
    },

    // Non-public items (e.g. digitised records) only for their owner and admins.
    async libraryItem(_: unknown, { id }: any, { prisma, user }: GraphQLContext) {
      const item = await prisma.libraryItem.findUnique({ where: { id } });
      return canViewItem(user, item) ? item : null;
    },

    // Resolves a permanent /l/<shortId> link. A hidden item still resolves
    // (available: false) so the link shows "no longer available", not a 404.
    // A non-public item resolves without its title for anyone but its owner
    // and admins: the item page itself then decides (it is signed in).
    async libraryPermalink(_: unknown, { shortId }: { shortId: string }, { prisma, user }: GraphQLContext) {
      if (!SHORT_ID_PATTERN.test(shortId)) return null;
      const item = await prisma.libraryItem.findUnique({
        where: { shortId },
        select: { id: true, shortId: true, title: true, hiddenAt: true, visibility: true, uploadedById: true, deleteAfter: true, ownerRemovedAt: true },
      });
      if (!item) return null;
      if (isPrivateItem(item) && !canViewItem(user, item)) {
        return { shortId: item.shortId, itemId: item.id, title: '', available: !item.hiddenAt };
      }
      return { shortId: item.shortId, itemId: item.id, title: item.title, available: !item.hiddenAt };
    },

    async libraryImportStatuses(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return Promise.all(LIBRARY_IMPORT_SOURCES.map((source) => getLibraryImportStatus(prisma, source)));
    },

    async searchLibraryImportSources(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      try {
        return await searchImportSources(prisma, input);
      } catch (error) {
        throw new GraphQLError(error instanceof Error ? error.message : 'Search failed.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
    },

    async libraryStats(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const [totalItems, byCategoryRaw, latest] = await Promise.all([
        prisma.libraryItem.count(),
        Promise.all(CATEGORIES.map(async (category) => ({ category, count: await prisma.libraryItem.count({ where: { category } }) }))),
        prisma.libraryItem.findFirst({ orderBy: { ingestedAt: 'desc' }, select: { ingestedAt: true } }),
      ]);
      return { totalItems, byCategory: byCategoryRaw, lastIngestedAt: latest?.ingestedAt ?? null };
    },

    async exportLibraryItemsCsv(_: unknown, { filter }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const where: any = {};
      if (filter?.category) where.category = filter.category;
      if (filter?.query) {
        where.OR = [
          { title: { contains: filter.query, mode: 'insensitive' } },
          { creator: { contains: filter.query, mode: 'insensitive' } },
        ];
      }
      const items = await prisma.libraryItem.findMany({ where, orderBy: { ingestedAt: 'desc' } });
      const header = 'id,source,ark,category,title,creator,date,documentType,isPublicDomainWork,permalink,hiddenAt,shareUrl';
      const rows = items.map((item: any) =>
        [
          item.id,
          item.source,
          item.ark,
          item.category,
          csvField(item.title),
          csvField(item.creator),
          csvField(item.date),
          csvField(item.documentType),
          String(item.isPublicDomainWork),
          item.permalink,
          item.hiddenAt?.toISOString() ?? '',
          libraryShareUrl(item.shortId),
        ].join(','),
      );
      return [header, ...rows].join('\n');
    },
  },

  Mutation: {
    async runLibraryIngest(_: unknown, { query, documentType }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      if (!query?.trim()) throw new GraphQLError('query is required.', { extensions: { code: 'BAD_USER_INPUT' } });

      const acquired = await acquireLibraryIngestLock(prisma);
      if (!acquired) {
        throw new GraphQLError('A library ingest is already running - try again shortly.', {
          extensions: { code: 'CONFLICT' },
        });
      }
      try {
        const result = await ingestLibraryTopic(prisma, query.trim(), documentType ?? undefined);
        // Thumbnails for the pulled items, in the background.
        void startLibraryImport(prisma, 'THUMBNAILS').catch(() => undefined);
        return result;
      } catch (error) {
        throw new GraphQLError(error instanceof Error ? error.message : 'Library ingest failed.', {
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
      } finally {
        await releaseLibraryIngestLock(prisma);
      }
    },

    async importLibrarySelection(_: unknown, { selections, query }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      let result;
      try {
        result = await importSelection(prisma, selections ?? [], query?.trim()?.slice(0, 200) || null);
      } catch (error) {
        throw new GraphQLError(error instanceof Error ? error.message : 'Import failed.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      // Files, page scans and card images follow in the background.
      if (result.imported.length && libraryMediaStoreConfigured()) void requestLibraryImport(prisma, 'MIRROR').catch(() => undefined);
      if (result.imported.length) relinkLibraryWorksSoon(prisma);
      return result;
    },

    // ADMIN: "not this work" - the pair stays recorded as rejected, so the
    // next recompute does not bring it back.
    async rejectLibraryWorkLink(_: unknown, { recordingId, scoreId }: { recordingId: string; scoreId: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      await prisma.libraryWorkLink.upsert({
        where: { recordingId_scoreId: { recordingId, scoreId } },
        create: { recordingId, scoreId, method: 'TITLE', rejectedAt: new Date() },
        update: { rejectedAt: new Date() },
      });
      return true;
    },

    async startLibraryImport(_: unknown, { source }: { source: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const key = LIBRARY_IMPORT_SOURCES.find((candidate) => candidate === source);
      if (!key) throw new GraphQLError('Unknown library source.', { extensions: { code: 'BAD_USER_INPUT' } });
      const status = await startLibraryImport(prisma, key);
      if (!status) {
        throw new GraphQLError('This import is already running - its progress is shown below.', { extensions: { code: 'CONFLICT' } });
      }
      return status;
    },

    async runOpenScoreIngest(_: unknown, { corpus = 'LIEDER' }: { corpus?: string | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const corpusKey = OPENSCORE_CORPORA.find((key) => key === (corpus ?? 'LIEDER'));
      if (!corpusKey) throw new GraphQLError('Unknown OpenScore corpus.', { extensions: { code: 'BAD_USER_INPUT' } });
      if (openScoreIngestRunning) {
        throw new GraphQLError('An OpenScore import is already running - try again shortly.', {
          extensions: { code: 'CONFLICT' },
        });
      }
      openScoreIngestRunning = true;
      try {
        return await ingestOpenScoreCorpus(prisma, corpusKey);
      } catch (error) {
        throw new GraphQLError(error instanceof Error ? error.message : 'OpenScore import failed.', {
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
      } finally {
        openScoreIngestRunning = false;
      }
    },
  },
};
