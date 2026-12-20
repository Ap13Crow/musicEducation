import { GraphQLError } from 'graphql';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { awardXpOnce } from './xp.js';
import { isOwnedUploadUrl } from '../lib/storage.js';
import { isValidEmail } from '../lib/mailOutbox.js';
import {
  isValidLeadDays, isValidCancellationDays, isValidPolicyPair,
  LEAD_DAYS_MIN, LEAD_DAYS_MAX, CANCELLATION_DAYS_MIN, CANCELLATION_DAYS_MAX,
} from '../lib/bookingPolicy.js';
import { getBookableSlots, validateBookableRange } from '../lib/bookableSlots.js';
import { siteSearch, searchInfo, TEACHER_SEARCH } from '../lib/siteSearch.js';
import { keycloakHasSecondFactor } from '../lib/keycloakAdmin.js';
import { PostalAddressError, validateSavedAddress } from '../lib/postalAddress.js';
import type { GraphQLContext } from '../types.js';
import { CONTACT_VISIBLE_TO, canSeeContact } from '../lib/contactVisibility.js';

function emptyConnection() {
  return { nodes: [], pageInfo: { hasNextPage: false, hasPreviousPage: false, totalCount: 0 } };
}

// The languages courses are published in (Course.language).
const COURSE_LANGUAGES = ['en', 'de', 'fr'];

const PROFILE_COMPLETED_XP = 50;

function isProfileComplete(profile: { displayName?: string | null; bio?: string | null; instruments?: string[] } | null | undefined): boolean {
  return Boolean(profile?.displayName?.trim() && profile?.bio?.trim() && (profile?.instruments?.length ?? 0) > 0);
}

type AvailabilitySlot = {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  timezone?: string;
};

const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function validateAvailabilitySlots(slots: AvailabilitySlot[]) {
  if (!Array.isArray(slots) || slots.length > 50) {
    throw new Error('Availability must contain at most 50 slots.');
  }

  for (const slot of slots) {
    if (!Number.isInteger(slot.dayOfWeek) || slot.dayOfWeek < 0 || slot.dayOfWeek > 6) {
      throw new Error('Availability dayOfWeek must be between 0 and 6.');
    }
    if (!TIME_PATTERN.test(slot.startTime) || !TIME_PATTERN.test(slot.endTime) || slot.startTime >= slot.endTime) {
      throw new Error('Availability times must use HH:MM and end after start.');
    }
    const startMinutes = Number(slot.startTime.slice(0, 2)) * 60 + Number(slot.startTime.slice(3));
    const endMinutes = Number(slot.endTime.slice(0, 2)) * 60 + Number(slot.endTime.slice(3));
    if (startMinutes % 15 !== 0 || endMinutes % 15 !== 0 || endMinutes - startMinutes < 60) {
      throw new Error('Availability must use 15-minute increments and last at least 60 minutes.');
    }
    if (slot.timezone && slot.timezone.length > 64) {
      throw new Error('Availability timezone is invalid.');
    }
    if (slot.timezone) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: slot.timezone }).format(new Date());
      } catch {
        throw new Error('Availability timezone is invalid.');
      }
    }
  }

  const ordered = [...slots].sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startTime.localeCompare(b.startTime));
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (
      previous.dayOfWeek === current.dayOfWeek &&
      (previous.timezone ?? 'Europe/Zurich') === (current.timezone ?? 'Europe/Zurich') &&
      current.startTime < previous.endTime
    ) {
      throw new Error('Availability intervals on the same day cannot overlap.');
    }
  }
}

export const userResolvers = {
  Query: {
    async me(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      if (!user) return null;
      return prisma.user.findUnique({
        where: { id: user.id },
        include: { profile: true, teacherProfile: true, gamification: true },
      });
    },

    // Whether the signed-in user has a passkey or authenticator app in
    // Keycloak (the admin banner asks for one only when not). null: unknown.
    async myPostalAddress(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      if (!user) return null;
      const row = await (prisma as any).userPostalAddress.findUnique({ where: { userId: user.id } });
      return row ? { ...row, updatedAt: row.updatedAt.toISOString() } : null;
    },

    async mySecondFactor(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      if (!user) return null;
      const identity = await prisma.userExternalIdentity.findFirst({ where: { userId: user.id, provider: 'keycloak' }, select: { externalId: true } });
      return identity ? keycloakHasSecondFactor(identity.externalId) : null;
    },

    async user(_: unknown, { id, email }: any, { prisma }: GraphQLContext) {
      if (id) return prisma.user.findFirst({ where: { id, status: 'ACTIVE' }, include: { profile: true, teacherProfile: true } });
      if (email) return prisma.user.findFirst({ where: { email, status: 'ACTIVE' }, include: { profile: true, teacherProfile: true } });
      return null;
    },

    // Matches on email, so admins only - anonymously it would be a lookup
    // service for who has an account.
    async searchUsers(_: unknown, { query, role, page = 1, limit = 20 }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const take = Math.min(Math.max(1, limit), 50);
      const skip = (Math.max(1, page) - 1) * take;
      const where: any = {
        status: 'ACTIVE',
        OR: [
          { profile: { displayName: { contains: query, mode: 'insensitive' } } },
          { email: { contains: query, mode: 'insensitive' } },
        ],
      };
      if (role) where.role = role;
      const [nodes, totalCount] = await Promise.all([
        prisma.user.findMany({ where, take, skip }),
        prisma.user.count({ where }),
      ]);
      return { nodes, pageInfo: { hasNextPage: skip + nodes.length < totalCount, hasPreviousPage: skip > 0, totalCount } };
    },

    async teachers(_: unknown, { filter, page = 1, limit = 20 }: any, { prisma }: GraphQLContext) {
      // Repair previously promoted teachers that predate automatic profile
      // provisioning. TEACHER only - unlike TEACHER, holding the ADMIN role
      // is not itself an expression of intent to teach, so this must not
      // silently provision (and thereby publicly list) a TeacherProfile for
      // every admin who happens to lack one. An admin becomes discoverable
      // below only once they actually have a TeacherProfile - typically via
      // applyAsTeacher, which admins are also allowed to call.
      const missingProfiles = await prisma.user.findMany({
        where: { role: 'TEACHER', status: 'ACTIVE', teacherProfile: null },
        include: { profile: true },
      });
      for (const candidate of missingProfiles) {
        await prisma.teacherProfile.upsert({
          where: { userId: candidate.id },
          create: {
            userId: candidate.id,
            instruments: candidate.profile?.instruments ?? [],
            musicStyles: candidate.profile?.musicStyles ?? [],
            languages: [],
            isAvailable: true,
          },
          update: {},
        });
      }

      // Users who currently hold the TEACHER role are publicly discoverable,
      // and so is an ADMIN who has gone through applyAsTeacher/set up a
      // TeacherProfile (admins are allowed to teach too - requireRole allows
      // TEACHER or ADMIN on every teacher-profile mutation). A TeacherProfile
      // row is never deleted on demotion (it's history — past courses/
      // bookings still reference it), so this role check — not row
      // existence — is what "is this person a teacher right now" means.
      //
      // Gated on isPublic, not isAvailable: isAvailable is booking
      // eligibility only (see bookSession, bookings.ts) - a teacher pausing
      // new bookings must not disappear from the directory entirely.
      const where: any = {
        isPublic: true,
        user: { role: { in: ['TEACHER', 'ADMIN'] }, status: 'ACTIVE' },
      };
      if (filter) {
        if (filter.instrument) where.instruments = { has: filter.instrument };
        if (filter.specialization) where.musicStyles = { has: filter.specialization };
        if (filter.format) where.teachingFormats = { has: filter.format };
        if (filter.maxHourlyRate !== undefined) where.hourlyRate = { lte: filter.maxHourlyRate };
        if (filter.minRating !== undefined) where.avgRating = { gte: filter.minRating };
        if (filter.minExperience !== undefined) where.experienceYears = { gte: filter.minExperience };
        if (filter.isAvailable !== undefined) where.isAvailable = filter.isAvailable;
        if (filter.city || filter.country) {
          where.user.profile = {
            is: {
              ...(filter.city ? { city: { equals: filter.city, mode: 'insensitive' } } : {}),
              ...(filter.country ? { country: { equals: filter.country, mode: 'insensitive' } } : {}),
            },
          };
        }
      }
      const search = await siteSearch(prisma, TEACHER_SEARCH, filter?.search);
      if (search) where.id = { in: search.ids };
      const skip = (page - 1) * limit;
      const availabilityFrom = filter?.availableFrom ? new Date(filter.availableFrom) : null;
      const availabilityTo = filter?.availableTo ? new Date(filter.availableTo) : null;
      if (Boolean(availabilityFrom) !== Boolean(availabilityTo)) {
        throw new GraphQLError('Choose both the start and end of the availability range.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      if (availabilityFrom && availabilityTo) {
        try {
          validateBookableRange(availabilityFrom, availabilityTo);
        } catch (error) {
          throw new GraphQLError(error instanceof Error ? error.message : 'Invalid availability range.', { extensions: { code: 'BAD_USER_INPUT' } });
        }
        // Availability is derived state: recurring rules alone are not
        // enough because bookings, live holds, time off and private/external
        // busy intervals can remove every opening. Resolve the real slots
        // before pagination so the result count and subsequent pages stay
        // honest instead of filtering only whichever 20 rows happened to
        // be fetched first.
        const candidates = await prisma.teacherProfile.findMany({
          where,
          orderBy: { avgRating: 'desc' },
          include: { user: { include: { profile: true } }, certifications: true, availability: true },
        });
        const matching = (await Promise.all(candidates.map(async (candidate) => ({
          candidate,
          hasOpening: (await getBookableSlots(prisma, candidate.id, availabilityFrom, availabilityTo, {
            instrument: filter?.instrument,
            limit: 1,
          })).length > 0,
        })))).filter((result) => result.hasOpening).map((result) => result.candidate);
        const nodes = matching.slice(skip, skip + limit);
        return {
          nodes,
          pageInfo: {
            hasNextPage: skip + nodes.length < matching.length,
            hasPreviousPage: page > 1,
            totalCount: matching.length,
          },
          search: searchInfo(search),
        };
      }
      const [nodes, totalCount] = await Promise.all([
        prisma.teacherProfile.findMany({
          where,
          skip,
          take: limit,
          orderBy: { avgRating: 'desc' },
          include: { user: { include: { profile: true } }, certifications: true, availability: true },
        }),
        prisma.teacherProfile.count({ where }),
      ]);
      return {
        nodes,
        pageInfo: { hasNextPage: skip + nodes.length < totalCount, hasPreviousPage: page > 1, totalCount },
        search: searchInfo(search),
      };
    },

    async teacher(_: unknown, { id }: any, { prisma, user }: GraphQLContext) {
      // Same rule as the `teachers` list: a demoted user's TeacherProfile row
      // survives (history), but they stop being discoverable as a teacher.
      const visibility = user?.role === 'ADMIN'
        ? {}
        : user
          ? { OR: [{ isPublic: true }, { userId: user.id }] }
          : { isPublic: true };
      return prisma.teacherProfile.findFirst({
        where: {
          id,
          ...visibility,
          user: { role: { in: ['TEACHER', 'ADMIN'] }, status: 'ACTIVE' },
        },
        include: { certifications: true, availability: true },
      });
    },

    async myAvailability(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      return prisma.studentAvailability.findMany({ where: { userId: user!.id }, orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }] });
    },
  },

  Mutation: {
    // The account's own postal address (private). null deletes it.
    async saveMyPostalAddress(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      if (!input) {
        await (prisma as any).userPostalAddress.deleteMany({ where: { userId: user.id } });
        return null;
      }
      let address;
      try {
        address = validateSavedAddress(input);
      } catch (error) {
        if (error instanceof PostalAddressError) throw new GraphQLError(error.message, { extensions: { code: 'BAD_USER_INPUT' } });
        throw error;
      }
      const row = await (prisma as any).userPostalAddress.upsert({ where: { userId: user.id }, create: { userId: user.id, ...address }, update: address });
      return { ...row, updatedAt: row.updatedAt.toISOString() };
    },

    async updateProfile(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const { displayName, bio, city, country, timezone, language, instruments, musicStyles, notificationEmail, weeklyDigestEmailEnabled, blogCommentEmailEnabled } = input;
      if (language !== undefined && !COURSE_LANGUAGES.includes(language)) {
        throw new GraphQLError('Choose English, German or French as course language.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      // Empty string clears a previously-set value; anything else must be a
      // real email - this feeds straight into an SMTP "to" address
      // (mailOutbox.ts's recipientAddresses), so a typo here would silently
      // blackhole every booking confirmation sent to it.
      if (notificationEmail && !isValidEmail(notificationEmail)) {
        throw new GraphQLError('Enter a valid notification email address, or leave it blank.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      const normalizedNotificationEmail = notificationEmail === undefined ? undefined : notificationEmail || null;
      const updated = await prisma.user.update({
        where: { id: user.id },
        data: {
          profile: {
            upsert: {
              create: {
                displayName,
                bio,
                city,
                country,
                timezone: timezone ?? 'Europe/Zurich',
                language: language ?? 'en',
                instruments: instruments ?? [],
                musicStyles: musicStyles ?? [],
                notificationEmail: normalizedNotificationEmail,
                weeklyDigestEmailEnabled: weeklyDigestEmailEnabled ?? true,
                blogCommentEmailEnabled: blogCommentEmailEnabled ?? true,
              },
              update: { displayName, bio, city, country, timezone, language, instruments, musicStyles, notificationEmail: normalizedNotificationEmail, weeklyDigestEmailEnabled, blogCommentEmailEnabled: blogCommentEmailEnabled ?? undefined },
            },
          },
        },
        include: { profile: true, teacherProfile: true, gamification: true },
      });
      // One-time XP for a filled-out profile - awardXpOnce's unique ledger key
      // ('self' per user) makes every save after the first a no-op, so it's
      // safe to just check completeness again on every update.
      if (isProfileComplete(updated.profile)) {
        await awardXpOnce(prisma, user.id, 'PROFILE_COMPLETED', 'self', PROFILE_COMPLETED_XP);
      }
      return updated;
    },

    async applyAsTeacher(_: unknown, _input: any, { prisma, user }: GraphQLContext) {
      // Keycloak is the authority for roles. This mutation provisions the local
      // Practice profile only after the access token already contains TEACHER/ADMIN.
      requireRole(user, 'TEACHER', 'ADMIN');
      return prisma.teacherProfile.upsert({
        where: { userId: user!.id },
        // isPublic defaults to the schema's true for everyone EXCEPT here:
        // holding ADMIN is not itself an expression of intent to teach (see
        // the `teachers` query above), so a profile created through this
        // self-service path for an ADMIN starts unlisted in the public
        // directory - reviewTeacherApplication/adminSetRole (real applicants
        // and explicit teacher promotions) keep the true default.
        create: { userId: user!.id, instruments: [], musicStyles: [], languages: [], isPublic: user!.role !== 'ADMIN' },
        update: {},
      });
    },

    async updateTeacherProfile(_: unknown, args: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      // These names are the GraphQL-facing ones (see TeacherProfile /
      // updateTeacherProfile in schema.graphql) - teachingBio/specializations
      // map onto the Prisma columns bio/musicStyles, same renaming the
      // TeacherProfile field resolvers below undo on the way out. Previously
      // this destructured the *column* names instead (bio, currency,
      // musicStyles, languages - none of which updateTeacherProfile actually
      // accepts as args), so every field but hourlyRate/instruments/
      // isAvailable/calendlyUsername was silently ignored.
      const {
        headline, teachingBio, hourlyRate, instruments, specializations, teachingFormats, isAvailable, isPublic, calendlyUsername,
        introVideoVisible, publicImageUrl, leadDays, cancellationDays, autoApproveNewStudents, autoApproveRecurringStudents,
      } = args;
      const data: Record<string, unknown> = {};
      // hourlyRate/calendlyUsername are nullable columns - an explicit null
      // is a legitimate "clear this" and Prisma accepts it.
      if (hourlyRate !== undefined) data.hourlyRate = hourlyRate;
      if (calendlyUsername !== undefined) data.calendlyUsername = calendlyUsername;
      if (autoApproveNewStudents !== undefined && autoApproveNewStudents !== null) data.autoApproveNewStudents = autoApproveNewStudents;
      if (autoApproveRecurringStudents !== undefined && autoApproveRecurringStudents !== null) data.autoApproveRecurringStudents = autoApproveRecurringStudents;
      // leadDays/cancellationDays are validated together (cancellationDays
      // >= leadDays + 1) against whichever value isn't being changed this
      // call - fetch the current row only when exactly one of the pair was
      // sent, since sending neither or both needs no extra lookup.
      if (leadDays !== undefined || cancellationDays !== undefined) {
        let effectiveLeadDays = leadDays;
        let effectiveCancellationDays = cancellationDays;
        if (effectiveLeadDays === undefined || effectiveCancellationDays === undefined) {
          const existing = await prisma.teacherProfile.findUnique({ where: { userId: user!.id } });
          if (effectiveLeadDays === undefined) effectiveLeadDays = existing?.leadDays ?? 1;
          if (effectiveCancellationDays === undefined) effectiveCancellationDays = existing?.cancellationDays ?? 2;
        }
        if (!isValidLeadDays(effectiveLeadDays)) {
          throw new GraphQLError(`leadDays must be an integer from ${LEAD_DAYS_MIN} to ${LEAD_DAYS_MAX}.`, { extensions: { code: 'BAD_USER_INPUT' } });
        }
        if (!isValidCancellationDays(effectiveCancellationDays)) {
          throw new GraphQLError(`cancellationDays must be an integer from ${CANCELLATION_DAYS_MIN} to ${CANCELLATION_DAYS_MAX}.`, { extensions: { code: 'BAD_USER_INPUT' } });
        }
        if (!isValidPolicyPair(effectiveLeadDays, effectiveCancellationDays)) {
          throw new GraphQLError(
            `cancellationDays (${effectiveCancellationDays}) must be at least leadDays + 1 (${effectiveLeadDays + 1}) - this leaves time for another student to book the released slot.`,
            { extensions: { code: 'BAD_USER_INPUT' } },
          );
        }
        if (leadDays !== undefined) data.leadDays = effectiveLeadDays;
        if (cancellationDays !== undefined) data.cancellationDays = effectiveCancellationDays;
      }
      // publicImageUrl: null clears the image (falls back to a neutral
      // placeholder in the UI); a non-null value must be a URL this exact
      // teacher actually got from requestUploadUrl(purpose:
      // TEACHER_PROFILE_IMAGE) - otherwise a caller could point the public
      // directory/profile at an arbitrary external URL.
      // Normally set by the dedicated /teacher/photo REST endpoint in
      // index.ts instead (saves straight to Postgres as a data: URL,
      // mirroring /profile/avatar - no S3_* secrets needed). Still accepts
      // a real S3 fileUrl here too, for a deployment that does have S3_*
      // configured.
      if (publicImageUrl !== undefined) {
        if (publicImageUrl !== null && !isOwnedUploadUrl(publicImageUrl, 'TEACHER_PROFILE_IMAGE', user!.id)) {
          throw new GraphQLError('publicImageUrl must come from requestUploadUrl(purpose: TEACHER_PROFILE_IMAGE).', {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        data.publicImageUrl = publicImageUrl;
      }
      // instruments/isAvailable/introVideoVisible/musicStyles are non-nullable
      // columns (String[]/Boolean with a default). The GraphQL args are still
      // nullable, so a client can send an explicit null even though the
      // schema doesn't attach any "clear it" meaning to that for these
      // fields - Prisma would otherwise reject writing null into a
      // non-nullable column with an opaque validation error. Treat an
      // explicit null the same as omitting the field (no-op) rather than
      // letting it reach Prisma.
      if (instruments !== undefined && instruments !== null) data.instruments = instruments;
      if (isAvailable !== undefined && isAvailable !== null) data.isAvailable = isAvailable;
      if (isPublic !== undefined && isPublic !== null) data.isPublic = isPublic;
      if (introVideoVisible !== undefined && introVideoVisible !== null) data.introVideoVisible = introVideoVisible;
      if (specializations !== undefined && specializations !== null) data.musicStyles = specializations;
      if (teachingFormats !== undefined && teachingFormats !== null) data.teachingFormats = teachingFormats;
      // headline has no independent column - TeacherProfile.headline is
      // derived from bio's first line (see the headline resolver below), so
      // an update needs to recompute both halves together. Rebuilding
      // data.bio from *stored* bio whenever headline was given (regardless
      // of whether teachingBio was given in the same call) discarded a
      // same-call teachingBio edit - exactly what the dashboard's profile
      // form does, sending both every save. Only fetch the existing row to
      // fill in whichever half wasn't actually provided this call.
      if (headline !== undefined || teachingBio !== undefined) {
        let newHeadline = headline;
        let newBody = teachingBio;
        if (newHeadline === undefined || newBody === undefined) {
          const existing = await prisma.teacherProfile.findUnique({ where: { userId: user!.id } });
          const existingLines = (existing?.bio ?? '').split(/\r?\n/);
          if (newHeadline === undefined) newHeadline = existingLines[0] ?? '';
          if (newBody === undefined) newBody = existingLines.slice(1).join('\n');
        }
        // filter(Boolean) here would drop an *intentionally cleared* empty
        // headline whenever the body is non-empty, collapsing bio down to
        // just the body - and headline() derives from bio's own first line,
        // so the body's own first line would then read back as a bogus
        // headline. Keep the headline slot (even empty) whenever there's a
        // body to protect, and only fall back to null when there's truly
        // nothing to store.
        const headlineLine = newHeadline ?? '';
        const bodyText = newBody ?? '';
        data.bio = headlineLine || bodyText ? `${headlineLine}\n${bodyText}` : null;
      }
      return prisma.teacherProfile.update({ where: { userId: user!.id }, data });
    },

    async addCertification(_: unknown, { title, issuingBody, issuedYear, documentUrl }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      const teacherProfile = await prisma.teacherProfile.findUnique({ where: { userId: user!.id } });
      if (!teacherProfile) throw new Error('Teacher profile not found.');
      return prisma.teacherCertification.create({
        data: { teacherProfileId: teacherProfile.id, title, issuingBody, issuedYear, documentUrl },
      });
    },

    async setInstrumentCapacity(_: unknown, { instrument, maxActiveStudents }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      if (!instrument?.trim()) throw new GraphQLError('Instrument is required.', { extensions: { code: 'BAD_USER_INPUT' } });
      if (maxActiveStudents !== null && maxActiveStudents !== undefined && (!Number.isInteger(maxActiveStudents) || maxActiveStudents < 0)) {
        throw new GraphQLError('maxActiveStudents must be a non-negative integer, or null for unlimited.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      const teacherProfile = await prisma.teacherProfile.findUnique({ where: { userId: user!.id } });
      if (!teacherProfile) throw new GraphQLError('Teacher profile required.', { extensions: { code: 'BAD_USER_INPUT' } });
      const cap = await prisma.teacherInstrumentCapacity.upsert({
        where: { teacherProfileId_instrument: { teacherProfileId: teacherProfile.id, instrument: instrument.trim() } },
        create: { teacherProfileId: teacherProfile.id, instrument: instrument.trim(), maxActiveStudents: maxActiveStudents ?? null },
        update: { maxActiveStudents: maxActiveStudents ?? null },
      });
      const activeStudentCount = await prisma.booking.findMany({
        where: { teacherProfileId: teacherProfile.id, instrument: cap.instrument, status: { in: ['CONFIRMED', 'COMPLETED'] } },
        distinct: ['userId'],
        select: { userId: true },
      }).then((rows) => rows.length);
      return {
        id: cap.id,
        instrument: cap.instrument,
        maxActiveStudents: cap.maxActiveStudents,
        activeStudentCount,
        remainingCapacity: cap.maxActiveStudents == null ? null : Math.max(0, cap.maxActiveStudents - activeStudentCount),
      };
    },

    async setAvailability(_: unknown, { slots }: { slots: AvailabilitySlot[] }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      validateAvailabilitySlots(slots);
      const teacherProfile = await prisma.teacherProfile.findUnique({ where: { userId: user!.id } });
      if (!teacherProfile) throw new Error('Teacher profile not found.');
      await prisma.$transaction(async (tx) => {
        await tx.teacherAvailability.deleteMany({ where: { teacherProfileId: teacherProfile.id } });
        if (slots.length > 0) {
          await tx.teacherAvailability.createMany({
            data: slots.map((s: any) => ({ dayOfWeek: s.dayOfWeek, startTime: s.startTime, endTime: s.endTime, timezone: s.timezone ?? 'Europe/Zurich', teacherProfileId: teacherProfile.id })),
          });
        }
      });
      return prisma.teacherAvailability.findMany({ where: { teacherProfileId: teacherProfile.id } });
    },

    async setStudentAvailability(_: unknown, { slots }: { slots: AvailabilitySlot[] }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      validateAvailabilitySlots(slots);
      await prisma.studentAvailability.deleteMany({ where: { userId: user!.id } });
      if (slots.length > 0) {
        await prisma.studentAvailability.createMany({
          data: slots.map((s: any) => ({
            userId: user!.id,
            dayOfWeek: s.dayOfWeek,
            startTime: s.startTime,
            endTime: s.endTime,
            timezone: s.timezone ?? 'Europe/Zurich',
          })),
        });
      }
      return prisma.studentAvailability.findMany({
        where: { userId: user!.id },
        orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
      });
    },

    async completeOnboarding(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      await prisma.userProfile.update({ where: { userId: user.id }, data: { onboardingDone: true } });
      return prisma.user.findUniqueOrThrow({ where: { id: user.id }, include: { profile: true, gamification: true } });
    },
  },

  User: {
    email(u: any, _: unknown, { user }: GraphQLContext) {
      return canSeeContact(u.id, user, u[CONTACT_VISIBLE_TO]) ? u.email : null;
    },
    async username(u: any, _: unknown, { user }: GraphQLContext) {
      if (!canSeeContact(u.id, user, u[CONTACT_VISIBLE_TO])) return u.id;
      return u.email?.split('@')[0] ?? u.id;
    },
    async displayName(u: any, _: unknown, { prisma, user }: GraphQLContext) {
      if (u.profile?.displayName) return u.profile.displayName;
      const profile = await prisma.userProfile.findUnique({ where: { userId: u.id }, select: { displayName: true } });
      if (profile?.displayName) return profile.displayName;
      if (canSeeContact(u.id, user, u[CONTACT_VISIBLE_TO])) return u.email?.split('@')[0] ?? 'Musician';
      return 'Musician';
    },
    isEmailVerified(u: any) {
      return Boolean(u.emailVerified);
    },
    async avatarUrl(u: any, _: unknown, { prisma }: GraphQLContext) {
      if (u.profile?.avatarUrl) return u.profile.avatarUrl;
      const profile = await prisma.userProfile.findUnique({ where: { userId: u.id }, select: { avatarUrl: true } });
      return profile?.avatarUrl ?? null;
    },
    async profile(u: any, _: unknown, { prisma }: GraphQLContext) {
      return prisma.userProfile.findUnique({ where: { userId: u.id } });
    },
    async teacherProfile(u: any, _: unknown, { prisma }: GraphQLContext) {
      return prisma.teacherProfile.findUnique({ where: { userId: u.id } });
    },
    async gamification(u: any, _: unknown, { prisma }: GraphQLContext) {
      return prisma.gamificationProfile.findUnique({ where: { userId: u.id } });
    },
    async enrollments(u: any, { page = 1, limit = 10 }: any, { prisma, user }: GraphQLContext) {
      if (!canSeeContact(u.id, user)) return emptyConnection();
      const skip = (page - 1) * limit;
      const where = { userId: u.id };
      // include: { course: true } so Enrollment.course's fast path (see
      // courses.ts) is hit for every row here instead of falling through to
      // its own per-row findUnique - without it, a request for N
      // enrollments' courses (e.g. the profile page) would issue N separate
      // queries.
      const [nodes, totalCount] = await Promise.all([
        prisma.enrollment.findMany({ where, skip, take: limit, include: { course: true } }),
        prisma.enrollment.count({ where }),
      ]);
      return { nodes, pageInfo: { hasNextPage: skip + nodes.length < totalCount, hasPreviousPage: page > 1, totalCount } };
    },
    async eventsPublished(u: any, { page = 1, limit = 10 }: any, { prisma }: GraphQLContext) {
      const skip = (page - 1) * limit;
      const where = { publisherId: u.id };
      const [nodes, totalCount] = await Promise.all([
        prisma.event.findMany({ where, skip, take: limit }),
        prisma.event.count({ where }),
      ]);
      return { nodes, pageInfo: { hasNextPage: skip + nodes.length < totalCount, hasPreviousPage: page > 1, totalCount } };
    },
    async followers(u: any, _: unknown, { prisma }: GraphQLContext) {
      const follows = await prisma.follow.findMany({ where: { followingId: u.id }, include: { follower: true } });
      return follows.map((f) => f.follower);
    },
    async following(u: any, _: unknown, { prisma }: GraphQLContext) {
      const follows = await prisma.follow.findMany({ where: { followerId: u.id }, include: { following: true } });
      return follows.map((f) => f.following);
    },
    async feedPosts(u: any, { page = 1, limit = 10 }: any, { prisma }: GraphQLContext) {
      const skip = (page - 1) * limit;
      const where = { authorId: u.id };
      const [nodes, totalCount] = await Promise.all([
        prisma.feedPost.findMany({ where, skip, take: limit, orderBy: { createdAt: 'desc' } }),
        prisma.feedPost.count({ where }),
      ]);
      return { nodes, pageInfo: { hasNextPage: skip + nodes.length < totalCount, hasPreviousPage: page > 1, totalCount } };
    },
  },
  UserProfile: {
    notificationEmail(profile: any, _: unknown, { user }: GraphQLContext) {
      return canSeeContact(profile.userId, user) ? (profile.notificationEmail ?? null) : null;
    },
    timezone(profile: any) {
      return profile.timezone ?? 'Europe/Zurich';
    },
    onboardingStep(profile: any) {
      return profile.onboardingStep ?? 0;
    },
  },
  TeacherProfile: {
    // bio stores headline as its first line, teachingBio as everything
    // after (see updateTeacherProfile) - teachingBio must strip that first
    // line back off, or it duplicates the headline at the top of the
    // self-presentation text every time it round-trips through a read.
    teachingBio(profile: any) {
      if (!profile.bio) return null;
      const body = profile.bio.split(/\r?\n/).slice(1).join('\n');
      return body || null;
    },
    headline(profile: any) {
      if (!profile.bio) return null;
      // An intentionally-cleared headline is stored as an empty first line
      // (see updateTeacherProfile) so it doesn't get confused with the
      // body's own first line - read back as null, not ''.
      const first = profile.bio.split(/\r?\n/, 1)[0].slice(0, 120);
      return first || null;
    },
    specializations(profile: any) {
      return profile.musicStyles ?? [];
    },
    yearsExperience(profile: any) {
      return profile.experienceYears ?? null;
    },
    locationCity(profile: any) {
      return profile.user?.profile?.city ?? null;
    },
    locationCountry(profile: any) {
      return profile.user?.profile?.country ?? null;
    },
    // Null whenever there's nothing to show, regardless of *why* - no link
    // set, or the teacher has toggled it off - so callers never need to
    // check introVideoVisible separately to decide whether to render it.
    // The owner/an admin still sees the raw link so they can flip the
    // toggle without having to re-paste it.
    introVideoUrl(profile: any, _: unknown, { user }: GraphQLContext) {
      if (!profile.introVideoUrl) return null;
      const isOwnerOrAdmin = user?.id === profile.userId || user?.role === 'ADMIN';
      return profile.introVideoVisible || isOwnerOrAdmin ? profile.introVideoUrl : null;
    },
    stripeAccountId(profile: any, _: unknown, { user }: GraphQLContext) {
      const isOwnerOrAdmin = user?.id === profile.userId || user?.role === 'ADMIN';
      return isOwnerOrAdmin ? (profile.stripeAccountId ?? null) : null;
    },
    stripePayoutsEnabled(profile: any, _: unknown, { user }: GraphQLContext) {
      const isOwnerOrAdmin = user?.id === profile.userId || user?.role === 'ADMIN';
      return isOwnerOrAdmin ? Boolean(profile.stripePayoutsEnabled) : null;
    },
    memberSince(profile: any) {
      return profile.createdAt;
    },
    autoApproveNewStudents(profile: any, _: unknown, { user }: GraphQLContext) {
      const isOwnerOrAdmin = user?.id === profile.userId || user?.role === 'ADMIN';
      return isOwnerOrAdmin ? profile.autoApproveNewStudents : null;
    },
    autoApproveRecurringStudents(profile: any, _: unknown, { user }: GraphQLContext) {
      const isOwnerOrAdmin = user?.id === profile.userId || user?.role === 'ADMIN';
      return isOwnerOrAdmin ? profile.autoApproveRecurringStudents : null;
    },
    async instrumentCapacities(profile: any, _: unknown, { prisma }: GraphQLContext) {
      const caps = await prisma.teacherInstrumentCapacity.findMany({ where: { teacherProfileId: profile.id } });
      if (caps.length === 0) return [];
      // One query for every instrument on this profile, not one per row -
      // the directory only ever resolves one teacher's capacities per
      // request here (unlike distinctStudentCount, which needed
      // DataLoader batching for a *list* of teachers). Prisma's groupBy
      // _count counts rows, not distinct userId, so a returning student's
      // second/third lesson would inflate the count against capacity -
      // `distinct` on (instrument, userId) is what actually matches the
      // "distinct student" definition capacity is meant to enforce.
      const distinctRows = await prisma.booking.findMany({
        where: { teacherProfileId: profile.id, instrument: { in: caps.map((c: any) => c.instrument) }, status: { in: ['CONFIRMED', 'COMPLETED'] } },
        distinct: ['instrument', 'userId'],
        select: { instrument: true },
      });
      const distinctCountByInstrument = new Map<string, number>();
      for (const row of distinctRows) {
        if (!row.instrument) continue;
        distinctCountByInstrument.set(row.instrument, (distinctCountByInstrument.get(row.instrument) ?? 0) + 1);
      }
      return caps.map((cap: any) => {
        const activeStudentCount = distinctCountByInstrument.get(cap.instrument) ?? 0;
        const remainingCapacity = cap.maxActiveStudents == null ? null : Math.max(0, cap.maxActiveStudents - activeStudentCount);
        return { id: cap.id, instrument: cap.instrument, maxActiveStudents: cap.maxActiveStudents, activeStudentCount, remainingCapacity };
      });
    },
    distinctStudentCount(profile: any, _: unknown, { loaders }: GraphQLContext) {
      return loaders.teacherDistinctStudentCount.load(profile.id);
    },
    publishedResourceCount(profile: any, _: unknown, { loaders }: GraphQLContext) {
      return loaders.teacherPublishedResourceCount.load(profile.id);
    },
    async user(profile: any, _: unknown, { prisma }: GraphQLContext) {
      if (profile.user) return profile.user;
      return prisma.user.findUnique({ where: { id: profile.userId }, include: { profile: true } });
    },
    async certifications(profile: any, _: unknown, { prisma }: GraphQLContext) {
      if (profile.certifications) return profile.certifications;
      return prisma.teacherCertification.findMany({ where: { teacherProfileId: profile.id } });
    },
    async availability(profile: any, _: unknown, { prisma }: GraphQLContext) {
      if (profile.availability) return profile.availability;
      return prisma.teacherAvailability.findMany({
        where: { teacherProfileId: profile.id },
        orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
      });
    },
    async bookableSlots(profile: any, { from, to, instrument, limit = 200 }: any, { prisma }: GraphQLContext) {
      try {
        return await getBookableSlots(prisma, profile.id, new Date(from), new Date(to), { instrument, limit });
      } catch (error) {
        throw new GraphQLError(error instanceof Error ? error.message : 'Invalid availability range.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
    },
    async nextBookableSlot(profile: any, { instrument }: any, { prisma }: GraphQLContext) {
      const from = new Date();
      const to = new Date(from.getTime() + 28 * 24 * 60 * 60 * 1000);
      const [slot] = await getBookableSlots(prisma, profile.id, from, to, { instrument, limit: 1 });
      return slot ?? null;
    },
  },
  GamificationProfile: {
    currentStreak() {
      return 0;
    },
  },
};
