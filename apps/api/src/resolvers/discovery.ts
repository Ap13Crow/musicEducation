import { GraphQLError } from 'graphql';
import { EXTERNAL_EVENT_ATTENDANCE_XP, externalEventRecommendationScore } from '@my-music-coach/external-events';
import { requireAuth } from '../middleware/auth.js';
import { siteSearch, searchInfo, EXTERNAL_EVENT_SEARCH } from '../lib/siteSearch.js';
import type { GraphQLContext } from '../types.js';
import { publicEventWhere } from './events.js';
import { groupEventCities, type CityRow } from '../lib/eventGeo.js';

/**
 * Read-only surface over ExternalEventProjection (see packages/database
 * schema.prisma). The worker's ticketmaster-ingest job populates this table;
 * the API only ever reads it — external rows never enter the authored Event
 * flow (createEvent/publishEvent), and this resolver never calls a provider
 * directly.
 */
// The public list's filter (also used by the events map): bookable listings
// only. Returns the site search too.
export async function externalEventWhere(prisma: GraphQLContext['prisma'], filter: any) {
  const where: any = {
    // Don't resurface a cached row past the provider's own cache guidance.
    // Kept as an AND-list so further OR clauses can be added without
    // overwriting this one under the same `where.OR` key.
    AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }] }],
  };
  if (filter?.city) where.city = { contains: filter.city, mode: 'insensitive' };
  // A city picked on the map: the listings' own names for it.
  if (Array.isArray(filter?.cities) && filter.cities.length) where.AND.push({ city: { in: filter.cities.slice(0, 50) } });
  if (filter?.country) where.country = filter.country;
  if (filter?.classification) where.classifications = { has: filter.classification };
  if (filter?.instrument) where.instruments = { has: filter.instrument };
  if (filter?.musicStyle) where.musicStyles = { has: filter.musicStyle };
  if (filter?.skillLevel) where.skillLevels = { has: filter.skillLevel };
  const search = await siteSearch(prisma, EXTERNAL_EVENT_SEARCH, filter?.search);
  if (search) where.id = { in: search.ids };

  where.startsAt = {};
  // Never events already in the past, even with a "from" date before today.
  const now = new Date();
  const from = filter?.minDate ? new Date(filter.minDate) : null;
  where.startsAt.gte = from && !Number.isNaN(from.getTime()) && from > now ? from : now;
  if (filter?.maxDate) where.startsAt.lte = new Date(filter.maxDate);
  return { where, search };
}

export const discoveryResolvers = {
  Query: {
    async externalEvents(_: unknown, { filter, page = 1, limit = 20 }: any, { prisma }: GraphQLContext) {
      const safeLimit = Math.max(1, Math.min(limit, 100));
      const safePage = Math.max(1, page);
      const { where, search } = await externalEventWhere(prisma, filter);
      const skip = (safePage - 1) * safeLimit;
      const [nodes, totalCount] = await Promise.all([
        prisma.externalEventProjection.findMany({
          where,
          skip,
          take: safeLimit,
          orderBy: { startsAt: 'asc' },
        }),
        prisma.externalEventProjection.count({ where }),
      ]);
      return {
        nodes,
        pageInfo: { hasNextPage: skip + nodes.length < totalCount, hasPreviousPage: safePage > 1, totalCount },
        search: searchInfo(search),
      };
    },

    // The events map: bookable events (both lists, same filters) by city.
    async eventCities(_: unknown, { filter, extFilter }: any, { prisma }: GraphQLContext) {
      const [{ where: nativeWhere }, { where: externalWhere }] = await Promise.all([publicEventWhere(prisma, filter ?? {}), externalEventWhere(prisma, extFilter ?? filter ?? {})]);
      const [native, external] = await Promise.all([
        prisma.event.groupBy({ by: ['city', 'country'], where: nativeWhere, _count: { _all: true } }),
        // By venue position too: each venue is placed on its own (a few
        // carry 0,0, which an average would drag into the sea).
        prisma.externalEventProjection.groupBy({ by: ['city', 'country', 'latitude', 'longitude'], where: externalWhere, _count: { _all: true } }),
      ]);
      const rows: CityRow[] = [
        ...native.map((row: any) => ({ city: row.city, country: row.country, count: row._count._all, latitude: null, longitude: null })),
        ...external.map((row: any) => ({ city: row.city, country: row.country, count: row._count._all, latitude: row.latitude ?? null, longitude: row.longitude ?? null })),
      ];
      const { groups, unplaced } = groupEventCities(rows);
      return { cities: groups, unplaced };
    },

    async recommendedExternalEvents(_: unknown, { limit = 6 }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const profile = await prisma.userProfile.findUnique({ where: { userId: user.id } });
      const instruments = profile?.instruments ?? [];
      const musicStyles = profile?.musicStyles ?? [];
      // No stated preferences yet - nothing to recommend against, and an
      // unfiltered "recommendation" would just be the full catalog again.
      if (instruments.length === 0 && musicStyles.length === 0) return [];

      const safeLimit = Math.max(1, Math.min(limit, 20));
      const candidates = await prisma.externalEventProjection.findMany({
        where: {
          startsAt: { gte: new Date() },
          OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
          AND: [
            {
              OR: [
                ...(instruments.length > 0 ? [{ instruments: { hasSome: instruments } }] : []),
                ...(musicStyles.length > 0 ? [{ musicStyles: { hasSome: musicStyles } }] : []),
              ],
            },
          ],
        },
        take: Math.min(100, safeLimit * 5),
        orderBy: { startsAt: 'asc' },
      });
      return candidates
        .map((event) => ({ event, score: externalEventRecommendationScore(event, profile) ?? 0 }))
        .sort((a, b) => b.score - a.score || a.event.startsAt.getTime() - b.event.startsAt.getTime())
        .slice(0, safeLimit)
        .map((item) => item.event);
    },

    async myRecentlyViewedExternalEvents(_: unknown, { limit = 10 }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const safeLimit = Math.max(1, Math.min(limit, 50));
      return prisma.externalEventEngagement.findMany({
        where: { userId: user.id },
        orderBy: { lastViewedAt: 'desc' },
        take: safeLimit,
      });
    },
  },

  Mutation: {
    // Called when a student actually clicks through to an external event
    // (e.g. "View tickets on Classictic") - upserts the engagement row so
    // it shows up in "recently visited," bumping lastViewedAt on a repeat
    // view rather than creating a duplicate row.
    async recordExternalEventView(_: unknown, { id }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const projection = await prisma.externalEventProjection.findUnique({ where: { id } });
      if (!projection) throw new GraphQLError('Event not found.', { extensions: { code: 'NOT_FOUND' } });
      return prisma.externalEventEngagement.upsert({
        where: { userId_externalEventProjectionId: { userId: user.id, externalEventProjectionId: id } },
        create: { userId: user.id, externalEventProjectionId: id },
        update: { lastViewedAt: new Date() },
      });
    },

    // Self-reported attendance, only allowed once the event has actually
    // started - there's no scanned-ticket signal available for an external
    // provider's event, this is the same trust level as any other
    // self-attested confirmation. Gates leaving a review (see reviews.ts).
    async confirmExternalEventAttendance(_: unknown, { id }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const projection = await prisma.externalEventProjection.findUnique({ where: { id } });
      if (!projection) throw new GraphQLError('Event not found.', { extensions: { code: 'NOT_FOUND' } });
      if (projection.startsAt > new Date()) {
        throw new GraphQLError('You can confirm attendance once the event has started.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      return prisma.externalEventEngagement.upsert({
        where: { userId_externalEventProjectionId: { userId: user.id, externalEventProjectionId: id } },
        create: { userId: user.id, externalEventProjectionId: id, attendanceConfirmedAt: new Date() },
        update: { attendanceConfirmedAt: new Date(), attendanceDeclinedAt: null },
      });
    },

    // Lets a student clear a post-event reminder when they clicked through
    // but did not actually attend. Once XP has been awarded, the event is
    // part of the learning ledger and cannot be reversed from this lightweight
    // self-service action.
    async declineExternalEventAttendance(_: unknown, { id }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const projection = await prisma.externalEventProjection.findUnique({ where: { id } });
      if (!projection) throw new GraphQLError('Event not found.', { extensions: { code: 'NOT_FOUND' } });
      if (projection.startsAt > new Date()) {
        throw new GraphQLError('You can decline participation once the event has started.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      const engagement = await prisma.externalEventEngagement.findUnique({
        where: { userId_externalEventProjectionId: { userId: user.id, externalEventProjectionId: id } },
      });
      if (engagement?.xpAwardedAt) {
        throw new GraphQLError('This event has already been evaluated and credited.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      return prisma.externalEventEngagement.upsert({
        where: { userId_externalEventProjectionId: { userId: user.id, externalEventProjectionId: id } },
        create: { userId: user.id, externalEventProjectionId: id, attendanceDeclinedAt: new Date() },
        update: { attendanceDeclinedAt: new Date(), attendanceConfirmedAt: null },
      });
    },
  },

  ExternalEventProjection: {
    async recommendationScore(event: any, _: unknown, { prisma, user }: GraphQLContext) {
      if (!user) return null;
      const profile = await prisma.userProfile.findUnique({ where: { userId: user.id } });
      return externalEventRecommendationScore(event, profile);
    },
    attendanceXp() {
      return EXTERNAL_EVENT_ATTENDANCE_XP;
    },
  },

  ExternalEventEngagement: {
    async externalEventProjection(engagement: any, _: unknown, { prisma }: GraphQLContext) {
      return prisma.externalEventProjection.findUnique({ where: { id: engagement.externalEventProjectionId } });
    },
  },
};
