import { GraphQLError } from 'graphql';
import { classicticConfigurationSource, isClassicticConfigured, runClassicticIngest } from '@my-music-coach/external-events';
import { requireRole } from '../middleware/auth.js';
import { deleteKeycloakUser, setKeycloakUserRealmRole, type ApplicationRealmRole } from '../lib/keycloakAdmin.js';
import { siteSearch, searchInfo, USER_SEARCH } from '../lib/siteSearch.js';
import type { GraphQLContext } from '../types.js';
import { auditAdminChange, redactSetting } from '../lib/adminAudit.js';

async function adminUserPage(
  { role, search: query, page = 1, limit = 50, includeDeactivated = false }: any,
  { prisma, user }: GraphQLContext,
) {
  requireRole(user, 'ADMIN');
  // Hidden by default: a DEACTIVATED user's Keycloak identity is gone
  // (see adminDeactivateUser / the worker's keycloak-user-sync job),
  // and the admin user list is where "did removing them actually work"
  // gets judged - leaving them mixed in with active accounts would look
  // exactly like the original bug (deleted-in-Keycloak users still
  // showing up here).
  const where: any = includeDeactivated ? {} : { status: 'ACTIVE' };
  if (role) where.role = role;
  const search = await siteSearch(prisma, USER_SEARCH, query);
  if (search) where.id = { in: search.ids };
  const nodes = await prisma.user.findMany({
    where,
    skip: (page - 1) * limit,
    take: limit,
    orderBy: { createdAt: 'desc' },
    include: { profile: true },
  });
  return { nodes, search: searchInfo(search) };
}

export const adminResolvers = {
  Query: {
    // Public (no requireRole) - the homepage's headline counters. Scoped to
    // what's actually live rather than raw table counts: PUBLISHED courses
    // only, upcoming events (native isPublished + startsAt in the future,
    // external not yet expired) so a page full of past events doesn't
    // inflate the count, STUDENT-role users, and teachers counted the same
    // way the public `teachers`/`teacher` queries do: a TeacherProfile row
    // for whoever currently holds the TEACHER or ADMIN role. A
    // TeacherProfile row is never deleted on demotion (it's history), so a
    // raw table count would include stale profiles for users no longer
    // discoverable as teachers at all.
    async platformStats(_: unknown, __: unknown, { prisma }: GraphQLContext) {
      const now = new Date();
      const [totalCourses, totalTeachers, totalStudents, nativeEvents, externalEvents, totalScores, totalRecordings] = await Promise.all([
        prisma.course.count({ where: { status: 'PUBLISHED' } }),
        prisma.teacherProfile.count({
          where: { isPublic: true, user: { role: { in: ['TEACHER', 'ADMIN'] }, status: 'ACTIVE' } },
        }),
        prisma.user.count({ where: { role: 'STUDENT', status: 'ACTIVE' } }),
        prisma.event.count({ where: { isPublished: true, startsAt: { gte: now } } }),
        // Same rule as the /events list: not started yet, and not expired.
        // Classictic sets no expiresAt, so without the start date every
        // concert ever imported was counted (14,595 past ones, Dec 2026).
        prisma.externalEventProjection.count({
          where: { startsAt: { gte: now }, OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] },
        }),
        prisma.libraryItem.count({ where: { category: 'SHEET_MUSIC', hiddenAt: null, visibility: 'PUBLIC' } }),
        prisma.libraryItem.count({ where: { category: 'AUDIO_RECORDING', hiddenAt: null, visibility: 'PUBLIC' } }),
      ]);
      return { totalCourses, totalTeachers, totalStudents, totalEvents: nativeEvents + externalEvents, totalScores, totalRecordings };
    },

    async adminSettings(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return prisma.adminSetting.findMany();
    },

    async mailOutbox(_: unknown, { status, limit = 100 }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const safeLimit = Math.max(1, Math.min(limit, 200));
      return prisma.mailOutboxMessage.findMany({
        where: status ? { status } : undefined,
        orderBy: { createdAt: 'desc' },
        take: safeLimit,
      });
    },

    async externalEventProviderStatus(_: unknown, { provider }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const now = new Date();
      const [totalEvents, activeEvents, latest, classicticSetting] = await Promise.all([
        prisma.externalEventProjection.count({ where: { provider } }),
        prisma.externalEventProjection.count({
          where: {
            provider,
            startsAt: { gte: now },
            OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
          },
        }),
        prisma.externalEventProjection.findFirst({
          where: { provider },
          orderBy: { fetchedAt: 'desc' },
          select: { fetchedAt: true },
        }),
        provider === 'CLASSICTIC'
          ? prisma.adminSetting.findUnique({ where: { key: 'classictic_discovery_enabled' } })
          : Promise.resolve(null),
      ]);
      const isClassictic = provider === 'CLASSICTIC';
      const isTicketmaster = provider === 'TICKETMASTER';
      return {
        provider,
        configured: isClassictic ? isClassicticConfigured() : isTicketmaster ? Boolean(process.env.TICKETMASTER_API_KEY) : false,
        enabled: isClassictic ? classicticSetting?.value !== 'false' : true,
        totalEvents,
        activeEvents,
        lastFetchedAt: latest?.fetchedAt ?? null,
        source: isClassictic ? classicticConfigurationSource() : isTicketmaster && process.env.TICKETMASTER_API_KEY ? 'api' : 'none',
      };
    },

    async adminStats(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      // totalTeachers is scoped the same way platformStats (above) is, and
      // for the same reason: a TeacherProfile row is never deleted on
      // demotion, so a raw prisma.teacherProfile.count() also counts every
      // stale profile left behind by a user who no longer holds the
      // TEACHER/ADMIN role - this admin tile was written independently of
      // platformStats and never got that fix, so it silently drifted out
      // of sync with the (correct) public homepage number.
      //
      // totalUsers/totalCourses/totalEvents/totalBookings/totalRevenue stay
      // (or, for totalEvents, become) raw, unfiltered totals - deliberately
      // *broader* than platformStats' "what's currently live" homepage
      // figure. Unlike a stale TeacherProfile, a DRAFT/ARCHIVED course or a
      // past/unpublished native event is real content an admin legitimately
      // wants the true count of, not a data-integrity artifact to filter
      // out. totalEvents does still gain the external-event count it was
      // missing entirely before (see externalEvents below) - that omission
      // was a real gap, not an intentional narrower scope.
      const [totalUsers, totalTeachers, totalCourses, nativeEvents, externalEvents, totalBookings, revenueAgg] =
        await Promise.all([
          prisma.user.count({ where: { status: 'ACTIVE' } }),
          prisma.teacherProfile.count({
            where: { user: { role: { in: ['TEACHER', 'ADMIN'] }, status: 'ACTIVE' } },
          }),
          prisma.course.count(),
          prisma.event.count(),
          prisma.externalEventProjection.count(),
          prisma.booking.count(),
          prisma.payment.aggregate({ _sum: { amount: true }, where: { status: 'SUCCEEDED' } }),
        ]);
      return {
        totalUsers,
        totalTeachers,
        totalCourses,
        totalEvents: nativeEvents + externalEvents,
        totalBookings,
        totalRevenue: revenueAgg._sum.amount ?? 0,
      };
    },

    async adminUsers(_: unknown, args: any, context: GraphQLContext) {
      return (await adminUserPage(args, context)).nodes;
    },

    // The admin user list with how its search went (SearchInfo), which a
    // bare [User!] has no room for. adminUsers stays for older callers.
    async adminUserPage(_: unknown, args: any, context: GraphQLContext) {
      return adminUserPage(args, context);
    },
  },

  Mutation: {
    async updateAdminSetting(_: unknown, { key, value }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const before = await prisma.adminSetting.findUnique({ where: { key } });
      const saved = await prisma.adminSetting.upsert({
        where: { key },
        create: { key, value },
        update: { value },
      });
      if (before?.value !== value) {
        await auditAdminChange(prisma, user!.id, {
          area: key.startsWith('digitisation.') ? 'digitisation.settings' : 'settings',
          action: 'update',
          target: key,
          before: redactSetting(key, before?.value),
          after: redactSetting(key, value),
        });
      }
      return saved;
    },

    // "Retry" only ever means requeuing a message that actually failed
    // (FAILED or DEAD_LETTER) - an unconditional update() here would also
    // happily reset an already-SENT message back to PENDING, and the
    // worker's mail-dispatch job would then send a real duplicate delivery
    // (e.g. a second booking-confirmation email) the next time it polls.
    // The updateMany WHERE guard makes that combination a no-op instead.
    async retryMailOutboxMessage(_: unknown, { id }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const message = await prisma.mailOutboxMessage.findUnique({ where: { id } });
      if (!message) throw new GraphQLError('Mail message not found.', { extensions: { code: 'NOT_FOUND' } });
      const requeued = await prisma.mailOutboxMessage.updateMany({
        where: { id, status: { in: ['FAILED', 'DEAD_LETTER'] } },
        data: { status: 'PENDING', attempts: 0, lastError: null, nextAttemptAt: new Date() },
      });
      if (requeued.count === 0) {
        throw new GraphQLError('Only a FAILED or DEAD_LETTER message can be retried.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      return prisma.mailOutboxMessage.findUniqueOrThrow({ where: { id } });
    },

    async runExternalEventIngest(_: unknown, { provider }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      if (provider !== 'CLASSICTIC') {
        throw new GraphQLError('Manual sync is currently available for Classictic only.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      try {
        return await runClassicticIngest(prisma);
      } catch (error) {
        throw new GraphQLError(error instanceof Error ? error.message : 'Classictic sync failed.', {
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
      }
    },

    // Schema name: adminSetRole
    async adminSetRole(_: unknown, { userId, role }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const validRoles: ApplicationRealmRole[] = ['STUDENT', 'TEACHER', 'ADMIN'];
      if (!validRoles.includes(role)) {
        throw new Error(`Invalid role. Must be one of: ${validRoles.join(', ')}`);
      }
      const identity = await prisma.userExternalIdentity.findFirst({
        where: { userId, provider: 'keycloak' },
      });
      if (identity) {
        await setKeycloakUserRealmRole(identity.externalId, role);
      }
      const updated = await prisma.$transaction(async (tx) => {
        const savedUser = await tx.user.update({
          where: { id: userId },
          data: { role },
          include: { profile: true },
        });
        if (role === 'TEACHER') {
          await tx.teacherProfile.upsert({
            where: { userId },
            create: {
              userId,
              instruments: savedUser.profile?.instruments ?? [],
              musicStyles: savedUser.profile?.musicStyles ?? [],
              languages: [],
              isAvailable: true,
            },
            update: {},
          });
        }
        return savedUser;
      });

      return updated;
    },

    // Schema name: adminBanUser — downgrades to STUDENT (minimum role; no hard-delete)
    async adminBanUser(_: unknown, { userId }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      if (userId === user!.id) {
        throw new Error('Cannot ban your own account.');
      }
      const identity = await prisma.userExternalIdentity.findFirst({
        where: { userId, provider: 'keycloak' },
      });
      if (identity) {
        await setKeycloakUserRealmRole(identity.externalId, 'STUDENT');
      }
      return prisma.user.update({ where: { id: userId }, data: { role: 'STUDENT' }, include: { profile: true } });
    },

    // Deletes the Keycloak identity first (the irreversible half) and only
    // marks Postgres DEACTIVATED once that succeeds - the reverse order
    // would risk a user the app already believes is gone still being able
    // to sign in. If the identity is already gone (404, e.g. deleted
    // directly in the Keycloak console moments earlier), deleteKeycloakUser
    // treats that as success too, so this mutation still finishes the
    // Postgres side cleanly. No matching UserExternalIdentity row means the
    // account was never linked to Keycloak (e.g. seed/test data) - nothing
    // to delete there, just mark it DEACTIVATED.
    async adminDeactivateUser(_: unknown, { userId }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      if (userId === user!.id) {
        throw new Error('Cannot deactivate your own account.');
      }
      const identity = await prisma.userExternalIdentity.findFirst({
        where: { userId, provider: 'keycloak' },
      });
      if (identity) {
        await deleteKeycloakUser(identity.externalId);
      }
      return prisma.$transaction(async (tx) => {
        await tx.teacherProfile.updateMany({
          where: { userId },
          data: { isPublic: false, isAvailable: false },
        });
        return tx.user.update({
          where: { id: userId },
          data: { status: 'DEACTIVATED', calendarFeedToken: null },
          include: { profile: true },
        });
      });
    },
  },

  // displayName/username/isEmailVerified/avatarUrl on User are resolved in
  // users.ts — mergeResolvers merges field-by-field, so a second definition
  // here for the same type+field would silently shadow that one (and did,
  // for these four, until this cleanup) rather than adding anything of its
  // own; both were behaviourally equivalent so no fix was needed there, but
  // keeping one copy is what "one source of truth" is supposed to mean.
};
