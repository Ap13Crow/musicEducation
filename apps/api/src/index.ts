import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@apollo/server/express4';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { readFileSync } from 'fs';
import { join } from 'path';
import pino from 'pino';
import { PrismaClient } from '@my-music-coach/database';
import { resolveRequestUser } from './middleware/auth.js';
import { resolvers } from './resolvers/index.js';
import { createLoaders } from './lib/loaders.js';
import { handleStripeWebhook, handleStripeV2Webhook } from './resolvers/payments.js';
import { restoredVersions } from './resolvers/library.js';
import { buildUserCalendarFeed } from './lib/calendarFeed.js';
import { fetchScoreBytes, isAllowedScoreSource } from './lib/openscore.js';
import { MUTOPIA_FTP_PREFIX } from './lib/openSources.js';
import { scheduleNightlyLibraryImports, startLibraryImport } from './lib/libraryImports.js';
import { scheduleMembershipSettlement } from './lib/membershipRevenue.js';
import { scheduleSupportAutomation } from './lib/supportAutomation.js';
import { scheduleRecordingPurge } from './lib/recordingDeletion.js';
import { WebhookSignatureError, handleEasyPostWebhook, scheduleShippingBookings } from './lib/digitisationShippingService.js';
import { verifyAttachmentToken } from './lib/supportTickets.js';
import { handleDigitisationMerchantWebhook } from './resolvers/digitisationOrders.js';
import { apollonSharesAccount, merchantSecretKey, merchantWebhookSecret } from './lib/digitisationMerchants.js';
import { verifyLinkToken } from './lib/signedLinks.js';
import { orderZipEntries, streamOrderZip } from './lib/digitisationZip.js';
import { privateRecordingZipEntries } from './lib/recordingsZip.js';
import { scheduleStorageGrace } from './lib/storageGrace.js';
import { scheduleCapacityWarnings } from './lib/storageCapacity.js';
import { scheduleDropOffLabels } from './lib/digitisationDropOff.js';
import { libraryFolderShareUrl, libraryQrCode, libraryShareUrl } from './lib/libraryLinks.js';
import { libraryMediaStoreConfigured, putStoredUpload, sendLibraryObject, sendStoredUpload } from './lib/libraryMediaStore.js';
import { isPrivateItem, mediaRequestAllowed } from './lib/libraryVisibility.js';
import { verifyPolicyToken } from './resolvers/digitisationAdmin.js';
import { verifyLocalUploadToken } from './lib/storage.js';
import { libraryMirrorPending } from './lib/libraryMirror.js';
import { eventCardImage } from './lib/eventImages.js';
import { relinkLibraryWorksSoon } from './lib/libraryWorkLinks.js';
import { configureDatabaseUrl } from './lib/databaseUrl.js';
import type { GraphQLContext } from './types.js';

// Errors are logged as { error }; pino only formats `err` by default.
const logger = pino({ level: process.env.LOG_LEVEL ?? 'info', serializers: { error: pino.stdSerializers.err } });

configureDatabaseUrl();
const prisma = new PrismaClient();

const schemaPath =
  process.env.GRAPHQL_SCHEMA_PATH ??
  join(process.cwd(), 'packages/graphql-schema/src/schema.graphql');
const typeDefs = readFileSync(schemaPath, 'utf-8');

// `resolvers` is the single merged map from resolvers/index.ts (every
// resolver module plus the DateTime/JSON scalars - no `Decimal`, the SDL
// declares none; see that file's own comment) - previously this
// file hand-rolled its own, narrower mergeResolvers() call that silently
// omitted teacherApplications/uploads/quizzes/xp/recommendations. A field
// with no resolver in the map falls back to reading a same-named property
// off the root value, which is always undefined here - for a non-null
// schema field (Query.storageConfigured: Boolean!, Query.teacherApplications:
// [TeacherApplication!]!) that produced exactly the reported
// "Cannot return null for non-nullable field" errors.
const schema = makeExecutableSchema({ typeDefs, resolvers });

async function main() {
  const app = express();
  const httpServer = createServer(app);
  app.disable('x-powered-by');
  app.use(cors({ origin: process.env.CORS_ORIGIN ?? 'http://web:3000', credentials: true }));

  if (process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET) {
    app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
      const signature = req.headers['stripe-signature'];
      if (typeof signature !== 'string') return res.status(400).send('Missing stripe-signature header');
      try {
        await handleStripeWebhook(prisma, req.body, signature);
        return res.json({ received: true });
      } catch (error) {
        logger.warn({ error }, 'Stripe webhook rejected');
        return res.status(400).send('Invalid Stripe webhook');
      }
    });
  }

  // Swiss pilot: Apollon Care AG's own Stripe account sends its events here
  // (https://mymusic.coach/api/webhooks/stripe-apollon-ch, proxied by the
  // web app), signed with its own endpoint secret. Never the shared one.
  // When Apollon's account is the shared one, its events arrive on
  // /webhooks/stripe instead and this endpoint does not exist.
  if (!apollonSharesAccount() && merchantSecretKey('APOLLON_CH') && merchantWebhookSecret('APOLLON_CH')) {
    app.post('/webhooks/stripe-apollon-ch', express.raw({ type: 'application/json' }), async (req, res) => {
      const signature = req.headers['stripe-signature'];
      if (typeof signature !== 'string') return res.status(400).send('Missing stripe-signature header');
      try {
        const result = await handleDigitisationMerchantWebhook(prisma, req.body, signature, 'APOLLON_CH');
        return res.json({ received: true, result });
      } catch (error: any) {
        if (error?.type === 'StripeSignatureVerificationError') {
          logger.warn({ error: error.message }, 'Swiss pilot Stripe webhook rejected');
          return res.status(400).send('Invalid Stripe webhook');
        }
        // Anything else is ours: 500 so Stripe delivers the event again.
        logger.error({ error }, 'Swiss pilot Stripe webhook failed');
        return res.status(500).send('Webhook failed');
      }
    });
  }

  // EasyPost tracker events for the digitisation service (slice 4). The
  // body is HMAC-signed with the webhook secret; registered in EasyPost as
  // https://mymusic.coach/api/webhooks/easypost (proxied by the web app).
  app.post('/webhooks/easypost', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
    const signature = req.headers['x-hmac-signature'];
    try {
      const result = await handleEasyPostWebhook(prisma, req.body as Buffer, typeof signature === 'string' ? signature : undefined);
      return res.json({ received: true, result });
    } catch (error) {
      if (error instanceof WebhookSignatureError) {
        logger.warn({ error: error.message }, 'EasyPost webhook rejected');
        return res.status(401).send('Invalid signature');
      }
      logger.error({ error }, 'EasyPost webhook failed');
      return res.status(500).send('Webhook failed');
    }
  });

  // Separate endpoint, separate signing secret - v2 thin events (Connect
  // account requirements/capability changes) are delivered to their own
  // event destination, distinct from the v1 webhook above. See
  // handleStripeV2Webhook's own comment for the Stripe Dashboard setup.
  if (process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET_V2) {
    app.post('/webhooks/stripe-v2', express.raw({ type: 'application/json' }), async (req, res) => {
      const signature = req.headers['stripe-signature'];
      if (typeof signature !== 'string') return res.status(400).send('Missing stripe-signature header');
      try {
        await handleStripeV2Webhook(prisma, req.body, signature);
        return res.json({ received: true });
      } catch (error) {
        logger.warn({ error }, 'Stripe v2 webhook rejected');
        return res.status(400).send('Invalid Stripe webhook');
      }
    });
  }

  // The default JSON body limit stays small (1mb, the original value) for
  // everything, including /graphql - a non-upload request shouldn't be able
  // to hand the server a huge body just because a handful of upload
  // endpoints need more room. The larger limit below is mounted only on
  // those specific paths, and *before* the general parser, so it's what
  // actually applies there (body-parser skips re-parsing a request whose
  // body a prior middleware already consumed) - Copilot review finding on
  // PR #53: the original version applied '10mb' globally, widening the
  // blast radius of an oversized-body request against every route.
  app.use(['/profile/avatar', '/teacher-application', '/teacher/photo'], express.json({ limit: '10mb' }));
  app.use(express.json({ limit: '1mb' }));

  app.post('/profile/avatar', async (req, res) => {
    const auth = await resolveRequestUser(req, prisma);
    if (!auth) return res.status(401).json({ error: 'Authentication required.' });
    const avatarUrl = parseInlineDataUrl(req.body?.avatarUrl, TEACHER_PHOTO_MIME_TYPES, TEACHER_PHOTO_MAX_BYTES);
    if (!avatarUrl) {
      return res.status(400).json({ error: 'Use a JPEG, PNG, or WebP image smaller than 500 KB.' });
    }
    await prisma.userProfile.upsert({
      where: { userId: auth.id },
      create: { userId: auth.id, avatarUrl, instruments: [], musicStyles: [] },
      update: { avatarUrl },
    });
    return res.json({ avatarUrl });
  });

  // ── Teacher application / profile files ────────────────────────────────
  //
  // Same mechanism as /profile/avatar above: saved straight to Postgres as
  // a data: URL, not routed through S3 at all - there's no presigned-upload
  // step, no S3_* secrets to configure, nothing that can be "not enabled on
  // this deployment yet". TeacherApplication (the pending application) and
  // TeacherProfile (the approved public profile) are separate entities with
  // their own photo column, so each gets its own small endpoint below,
  // mirroring the /profile/avatar → UserProfile.avatarUrl relationship.
  //
  // applyForTeacher/updateTeacherProfile (the GraphQL mutations) still also
  // accept a real S3 fileUrl for imageUrl/cvUrl/audioSampleUrl/
  // publicImageUrl/documentUrls, for a deployment that does have S3_*
  // configured and prefers that path - these REST endpoints are simply
  // what the web app itself calls today. (These columns are documented in
  // the Prisma schema/GraphQL SDL as "object storage, never inline file
  // data" - that comment predates this REST path and is now stale for
  // exactly these fields; update it alongside this file.)
  //
  // Validates that `value` is a well-formed data: URL for one of
  // `allowedMimeTypes` and that its *decoded* byte size is within
  // maxBytes, returning the value back for convenience or null if
  // invalid. Two things the original version of these endpoints (PR #53)
  // didn't check, per Copilot review: the base64 payload must actually be
  // decodable (well-formed length/padding - a malformed string like the
  // single character "A" matched a bare prefix+length check but isn't a
  // real image), and the size limit is enforced against the *decoded*
  // byte count, not the longer encoded string length that the old length
  // check compared against - so the enforced limit now genuinely matches
  // what each endpoint's error message says ("smaller than 4 MB" etc).
  function parseInlineDataUrl(value: unknown, allowedMimeTypes: string[], maxBytes: number): string | null {
    if (typeof value !== 'string') return null;
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]+=*)$/.exec(value);
    if (!match || !allowedMimeTypes.includes(match[1])) return null;
    const base64 = match[2];
    const paddingLength = (/=*$/.exec(base64) as RegExpExecArray)[0].length;
    if (base64.length % 4 !== 0 || paddingLength > 2) return null;
    const decodedBytes = Math.floor((base64.length * 3) / 4) - paddingLength;
    if (decodedBytes > maxBytes) return null;
    return value;
  }

  function decodeInlineDataUrl(value: string): { contentType: string; bytes: Buffer } | null {
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]+=*)$/.exec(value);
    if (!match) return null;
    const base64 = match[2];
    const paddingLength = (/=*$/.exec(base64) as RegExpExecArray)[0].length;
    if (base64.length % 4 !== 0 || paddingLength > 2) return null;
    return { contentType: match[1], bytes: Buffer.from(base64, 'base64') };
  }

  function extensionForContentType(contentType: string): string {
    if (contentType === 'application/pdf') return 'pdf';
    if (contentType === 'audio/mpeg') return 'mp3';
    if (contentType === 'audio/mp4') return 'm4a';
    if (contentType === 'audio/wav' || contentType === 'audio/x-wav') return 'wav';
    if (contentType === 'audio/ogg') return 'ogg';
    if (contentType === 'image/jpeg') return 'jpg';
    if (contentType === 'image/png') return 'png';
    return 'bin';
  }

  const TEACHER_PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
  const TEACHER_PHOTO_MAX_BYTES = 500 * 1024;
  const TEACHER_DOCUMENT_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];
  const TEACHER_DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;
  const TEACHER_AUDIO_MIME_TYPES = ['audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/x-wav', 'audio/ogg'];
  const TEACHER_AUDIO_MAX_BYTES = 6 * 1024 * 1024;

  // Applicant may add a photo on step 1 of the wizard well before the
  // final "Submit application" step reaches applyForTeacher, so no
  // TeacherApplication row may exist yet - upsert rather than update-only.
  // Every other field stays whatever it already was (null on first
  // creation); applyForTeacher's own upsert fills and validates the rest
  // at actual submission time.
  app.post('/teacher-application/photo', async (req, res) => {
    const auth = await resolveRequestUser(req, prisma);
    if (!auth) return res.status(401).json({ error: 'Authentication required.' });
    const imageUrl = parseInlineDataUrl(req.body?.imageUrl, TEACHER_PHOTO_MIME_TYPES, TEACHER_PHOTO_MAX_BYTES);
    if (!imageUrl) {
      return res.status(400).json({ error: 'Use a JPEG, PNG, or WebP image smaller than 500 KB.' });
    }
    await prisma.teacherApplication.upsert({
      where: { userId: auth.id },
      create: { userId: auth.id, status: 'DRAFT', imageUrl, instruments: [] },
      update: { imageUrl },
    });
    return res.json({ imageUrl });
  });

  app.post('/teacher-application/cv', async (req, res) => {
    const auth = await resolveRequestUser(req, prisma);
    if (!auth) return res.status(401).json({ error: 'Authentication required.' });
    const cvUrl = parseInlineDataUrl(req.body?.cvUrl, ['application/pdf'], TEACHER_DOCUMENT_MAX_BYTES);
    if (!cvUrl) {
      return res.status(400).json({ error: 'Use a PDF smaller than 4 MB.' });
    }
    await prisma.teacherApplication.upsert({
      where: { userId: auth.id },
      create: { userId: auth.id, status: 'DRAFT', cvUrl, instruments: [] },
      update: { cvUrl },
    });
    return res.json({ cvUrl });
  });

  app.post('/teacher-application/audio', async (req, res) => {
    const auth = await resolveRequestUser(req, prisma);
    if (!auth) return res.status(401).json({ error: 'Authentication required.' });
    const audioSampleUrl = parseInlineDataUrl(req.body?.audioSampleUrl, TEACHER_AUDIO_MIME_TYPES, TEACHER_AUDIO_MAX_BYTES);
    if (!audioSampleUrl) {
      return res.status(400).json({ error: 'Use an audio file smaller than 6 MB.' });
    }
    await prisma.teacherApplication.upsert({
      where: { userId: auth.id },
      create: { userId: auth.id, status: 'DRAFT', audioSampleUrl, instruments: [] },
      update: { audioSampleUrl },
    });
    return res.json({ audioSampleUrl });
  });

  // Appends rather than replaces - matches the web wizard's "new ones are
  // added, not replaced" copy for this field. Uses Prisma's atomic `push`
  // rather than a findUnique-then-rebuild-the-array upsert (the original
  // version of this endpoint) - two concurrent requests (two tabs, or a
  // retried request) reading the same starting array before either writes
  // back could silently drop one of the two additions; `push` is applied
  // directly by Postgres against the current row, so it can't lose a
  // concurrent append.
  app.post('/teacher-application/document', async (req, res) => {
    const auth = await resolveRequestUser(req, prisma);
    if (!auth) return res.status(401).json({ error: 'Authentication required.' });
    const documentUrl = parseInlineDataUrl(req.body?.documentUrl, TEACHER_DOCUMENT_MIME_TYPES, TEACHER_DOCUMENT_MAX_BYTES);
    if (!documentUrl) {
      return res.status(400).json({ error: 'Use a PDF, JPEG, or PNG smaller than 4 MB.' });
    }
    const application = await prisma.teacherApplication.upsert({
      where: { userId: auth.id },
      create: { userId: auth.id, status: 'DRAFT', documentUrls: [documentUrl], instruments: [] },
      update: { documentUrls: { push: documentUrl } },
    });
    return res.json({ documentUrls: application.documentUrls });
  });

  app.get('/teacher-application/:applicationId/attachment/:kind/:index?', async (req, res) => {
    const auth = await resolveRequestUser(req, prisma);
    if (!auth) return res.status(401).json({ error: 'Authentication required.' });
    const application = await prisma.teacherApplication.findUnique({
      where: { id: req.params.applicationId },
      select: { userId: true, cvUrl: true, audioSampleUrl: true, documentUrls: true },
    });
    if (!application) return res.status(404).json({ error: 'Application not found.' });
    if (auth.role !== 'ADMIN' && application.userId !== auth.id) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const index = Number(req.params.index ?? 0);
    const kind = req.params.kind;
    const url =
      kind === 'cv'
        ? application.cvUrl
        : kind === 'audio'
          ? application.audioSampleUrl
          : kind === 'document' && Number.isInteger(index) && index >= 0
            ? application.documentUrls[index]
            : null;
    if (!url) return res.status(404).json({ error: 'Attachment not found.' });

    if (/^https?:\/\//i.test(url)) return res.redirect(url);
    const decoded = decodeInlineDataUrl(url);
    if (!decoded) return res.status(415).json({ error: 'Attachment is not readable.' });
    const ext = extensionForContentType(decoded.contentType);
    res.setHeader('Content-Type', decoded.contentType);
    res.setHeader('Content-Length', String(decoded.bytes.length));
    res.setHeader('Content-Disposition', `inline; filename="teacher-application-${kind}.${ext}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(decoded.bytes);
  });

  app.post('/teacher/photo', async (req, res) => {
    const auth = await resolveRequestUser(req, prisma);
    if (!auth || (auth.role !== 'TEACHER' && auth.role !== 'ADMIN')) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const publicImageUrl = parseInlineDataUrl(req.body?.publicImageUrl, TEACHER_PHOTO_MIME_TYPES, TEACHER_PHOTO_MAX_BYTES);
    if (!publicImageUrl) {
      return res.status(400).json({ error: 'Use a JPEG, PNG, or WebP image smaller than 500 KB.' });
    }
    const teacherProfile = await prisma.teacherProfile.findUnique({ where: { userId: auth.id } });
    if (!teacherProfile) return res.status(404).json({ error: 'Teacher profile not found.' });
    await prisma.teacherProfile.update({ where: { userId: auth.id }, data: { publicImageUrl } });
    return res.json({ publicImageUrl });
  });
  // Token-authenticated calendar subscription feed (Phase 6) - a calendar
  // app (Apple Calendar, Google Calendar, Outlook "subscribe from web")
  // polls this URL directly with no session cookie and no OAuth, so it's
  // deliberately outside authMiddleware/the GraphQL context. The token
  // itself is the credential (see User.calendarFeedToken and
  // rotateCalendarFeedToken in externalCalendar.ts) - constant-time
  // comparison isn't needed here since it's a unique-indexed DB lookup, not
  // a string comparison against a known value.
  app.get('/calendar/feed/:token', async (req, res) => {
    const raw = req.params.token;
    const token = raw.endsWith('.ics') ? raw.slice(0, -4) : raw;
    if (!token) return res.status(404).send('Not found');
    try {
      const user = await prisma.user.findUnique({ where: { calendarFeedToken: token } });
      if (!user) return res.status(404).send('Not found');
      const ics = await buildUserCalendarFeed(prisma, user.id);
      res.setHeader('content-type', 'text/calendar; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.setHeader('content-disposition', 'inline; filename="mymusic-coach.ics"');
      return res.send(ics);
    } catch (error) {
      logger.error({ error }, 'Calendar feed generation failed');
      return res.status(500).send('Calendar feed temporarily unavailable');
    }
  });

  // Public, no session: library scores are openly licensed (see
  // lib/openscore.ts). Only a stored, allowlisted upstream URL is ever
  // fetched - the client supplies an item id, never a URL.
  // The local copy (lib/libraryMirror.ts) of an item's file, if stored.
  // A non-public item's files need the media signature (?t=) its GraphQL
  // URLs carry (lib/libraryVisibility.ts); they are never cached publicly.
  async function storedMedia(req: express.Request, kind: 'SCORE' | 'FILE' | 'PAGE' | 'TRACK', position: number) {
    const itemId = req.params.id;
    if (!libraryMediaStoreConfigured() || !Number.isInteger(position)) return null;
    const media = await prisma.libraryItemMedia.findUnique({
      where: { itemId_kind_position: { itemId, kind, position } },
      select: { sha256: true, item: { select: { id: true, hiddenAt: true, visibility: true } } },
    });
    if (!media || !mediaRequestAllowed(media.item, req.query.t)) return null;
    return { sha256: media.sha256, private: isPrivateItem(media.item) };
  }
  const sendItemMedia = (req: express.Request, res: express.Response, media: { sha256: string; private: boolean }) =>
    sendLibraryObject(req, res, media.sha256, { private: media.private });

  app.get('/library/items/:id/score.mxl', async (req, res) => {
    try {
      const local = await storedMedia(req, 'SCORE', 0);
      if (local) return await sendItemMedia(req, res, local);
      const item = await prisma.libraryItem.findUnique({
        where: { id: req.params.id },
        select: { id: true, musicXmlSourceUrl: true, hiddenAt: true, visibility: true },
      });
      if (!item?.musicXmlSourceUrl || isPrivateItem(item) || item.hiddenAt || !isAllowedScoreSource(item.musicXmlSourceUrl)) {
        return res.status(404).send('Not found');
      }
      const bytes = await fetchScoreBytes(item.musicXmlSourceUrl);
      res.setHeader('content-type', 'application/vnd.recordare.musicxml');
      res.setHeader('cache-control', 'public, max-age=31536000, immutable');
      return res.send(bytes);
    } catch (error) {
      logger.error({ error, id: req.params.id }, 'Library score fetch failed');
      return res.status(502).send('Score temporarily unavailable');
    }
  });

  // Card thumbnails, generated once by lib/libraryThumbnails.ts. The URL
  // never changes for an item, but a regenerated image must show up, so a
  // week of caching rather than immutable.
  // A support ticket attachment: only with the signed link the API gives to
  // people who may read the ticket (lib/supportTickets.ts attachmentUrl).
  app.get('/support/attachments/:messageId/:index', async (req, res) => {
    try {
      const index = Number(req.params.index);
      if (!Number.isInteger(index) || index < 0 || !verifyAttachmentToken(req.params.messageId, index, req.query.t)) return res.status(404).send('Not found');
      const message = await prisma.ticketMessage.findUnique({ where: { id: req.params.messageId }, select: { attachments: true } });
      const file = Array.isArray(message?.attachments) ? (message!.attachments as any[])[index] : null;
      if (!file?.sha256) return res.status(404).send('Not found');
      res.setHeader('content-disposition', `${String(file.contentType).startsWith('image/') ? 'inline' : 'attachment'}; filename="${String(file.name ?? 'file').replace(/"/g, '')}"`);
      res.setHeader('x-content-type-options', 'nosniff');
      return await sendLibraryObject(req, res, file.sha256, { private: true });
    } catch (error) {
      logger.error({ error, id: req.params.messageId }, 'Support attachment fetch failed');
      if (!res.headersSent) res.status(500).send('File unavailable');
    }
  });

  // A PDF policy document of the digitisation service: published versions
  // are public; a draft needs the admin's signed link (?t=).
  app.get('/digitisation/policies/:id/file', async (req, res) => {
    try {
      const doc = await prisma.policyDocument.findUnique({ where: { id: req.params.id } });
      if (!doc || doc.format !== 'PDF' || !doc.fileSha256) return res.status(404).send('Not found');
      const isPublic = Boolean(doc.publishedAt);
      if (!isPublic && !verifyPolicyToken(doc.id, req.query.t)) return res.status(404).send('Not found');
      res.setHeader('content-disposition', `inline; filename="${(doc.fileName ?? 'document.pdf').replace(/"/g, '')}"`);
      return await sendLibraryObject(req, res, doc.fileSha256, { private: !isPublic });
    } catch (error) {
      logger.error({ error, id: req.params.id }, 'Policy document fetch failed');
      if (!res.headersSent) res.status(500).send('Document unavailable');
    }
  });

  // The customer's own prepaid return label (returnMethod OWN_LABEL), for
  // the owner and the lab. Signed link only (presentOrder hands it out).
  app.get('/digitisation/orders/:number/return-label', async (req, res) => {
    try {
      const order = await prisma.digitisationOrder.findUnique({ where: { number: String(req.params.number) }, select: { id: true, returnLabel: true } });
      const label = order?.returnLabel as any;
      if (!order || !label?.sha256 || !verifyLinkToken('return-label', order.id, req.query.t)) return res.status(404).send('Not found');
      res.setHeader('content-disposition', `inline; filename="return-label-${String(req.params.number).replace(/[^A-Za-z0-9-]/g, '')}"`);
      return await sendLibraryObject(req, res, label.sha256, { private: true });
    } catch (error) {
      logger.error({ error, order: req.params.number }, 'Return label fetch failed');
      if (!res.headersSent) res.status(500).send('Label unavailable');
    }
  });

  // All recordings of a digitisation order as one ZIP (stored, streamed).
  // Signed link only: the order page gives it to the owner and admins.
  app.get('/digitisation/orders/:number/recordings.zip', async (req, res) => {
    try {
      const found = await orderZipEntries(prisma, req.params.number, req.query.t);
      if (!found) return res.status(404).send('Not found');
      res.setHeader('content-type', 'application/zip');
      res.setHeader('cache-control', 'private, no-store');
      res.setHeader('content-disposition', `attachment; filename="${found.order.number}-recordings.zip"`);
      await streamOrderZip(res, found.entries);
      res.end();
    } catch (error) {
      logger.error({ error, order: req.params.number }, 'Recordings ZIP failed');
      if (!res.headersSent) res.status(500).send('ZIP unavailable');
      else res.destroy();
    }
  });

  // A person's private recordings as one ZIP (My recordings, "Download all
  // as .zip"). Signed link only: myRecordingStorage gives it to the owner.
  app.get('/library/recordings/:userId/private.zip', async (req, res) => {
    try {
      const entries = await privateRecordingZipEntries(prisma, req.params.userId, req.query.t);
      if (!entries) return res.status(404).send('Not found');
      res.setHeader('content-type', 'application/zip');
      res.setHeader('cache-control', 'private, no-store');
      res.setHeader('content-disposition', 'attachment; filename="my-recordings.zip"');
      await streamOrderZip(res, entries);
      res.end();
    } catch (error) {
      logger.error({ error }, 'Private recordings ZIP failed');
      if (!res.headersSent) res.status(500).send('ZIP unavailable');
      else res.destroy();
    }
  });

  app.get('/library/items/:id/thumbnail', async (req, res) => {
    try {
      const thumbnail = await prisma.libraryItemThumbnail.findUnique({
        where: { itemId: req.params.id },
        include: { item: { select: { id: true, hiddenAt: true, visibility: true } } },
      });
      if (!thumbnail || !mediaRequestAllowed(thumbnail.item, req.query.t)) return res.status(404).send('Not found');
      res.setHeader('content-type', thumbnail.contentType);
      res.setHeader('cache-control', isPrivateItem(thumbnail.item) ? 'private, max-age=3600' : 'public, max-age=604800');
      return res.send(Buffer.from(thumbnail.bytes));
    } catch (error) {
      logger.error({ error, id: req.params.id }, 'Library thumbnail fetch failed');
      return res.status(500).send('Thumbnail unavailable');
    }
  });

  // External event pictures, trimmed and cropped to the card shape by
  // lib/eventImages.ts. Only an event's own stored imageUrl is fetched, so
  // this is no open proxy. If the conversion fails, the original picture.
  app.get('/events/external/:id/image', async (req, res) => {
    let imageUrl: string | null = null;
    try {
      const event = await prisma.externalEventProjection.findUnique({ where: { id: req.params.id }, select: { imageUrl: true } });
      imageUrl = event?.imageUrl ?? null;
      if (!imageUrl || !/^https:\/\//.test(imageUrl)) return res.status(404).send('Not found');
      const image = await eventCardImage(imageUrl);
      res.setHeader('content-type', 'image/jpeg');
      res.setHeader('cache-control', 'public, max-age=604800');
      return res.send(image);
    } catch (error) {
      logger.warn({ error, id: req.params.id }, 'Event card image failed');
      return imageUrl ? res.redirect(302, imageUrl) : res.status(500).send('Image unavailable');
    }
  });

  // QR code of an item's permanent /l/<shortId> link (or one file's, with
  // ?file=<n>). Public like the link itself; the admin UI is what offers it.
  app.get('/library/items/:id/qr.:format(svg|png)', async (req, res) => {
    try {
      const item = await prisma.libraryItem.findUnique({ where: { id: req.params.id }, select: { shortId: true, files: true, visibility: true } });
      // Private items have no shareable link, so no QR code either.
      if (!item || isPrivateItem(item)) return res.status(404).send('Not found');
      const fileNumber = req.query.file === undefined ? undefined : Number(req.query.file);
      const fileCount = Array.isArray(item.files) ? item.files.length : 0;
      if (fileNumber !== undefined && !(Number.isInteger(fileNumber) && fileNumber >= 1 && fileNumber <= fileCount)) {
        return res.status(404).send('Not found');
      }
      const format = req.params.format as 'svg' | 'png';
      const body = await libraryQrCode(libraryShareUrl(item.shortId, fileNumber), format);
      res.setHeader('content-type', format === 'svg' ? 'image/svg+xml' : 'image/png');
      res.setHeader('cache-control', 'public, max-age=31536000, immutable');
      if (req.query.download) {
        const name = `mymusic-coach-${item.shortId}${fileNumber ? `-${fileNumber}` : ''}.${format}`;
        res.setHeader('content-disposition', `attachment; filename="${name}"`);
      }
      return res.send(body);
    } catch (error) {
      logger.error({ error, id: req.params.id }, 'Library QR code generation failed');
      return res.status(500).send('QR code unavailable');
    }
  });

  // QR code of a public folder's /f/<shortId> link - 404 unless an admin has
  // made the folder public, so a private folder's id reveals nothing.
  app.get('/library/folders/:id/qr.:format(svg|png)', async (req, res) => {
    try {
      const folder = await prisma.libraryFolder.findUnique({ where: { id: req.params.id }, select: { shortId: true, isPublic: true } });
      if (!folder?.isPublic) return res.status(404).send('Not found');
      const format = req.params.format as 'svg' | 'png';
      const body = await libraryQrCode(libraryFolderShareUrl(folder.shortId), format);
      res.setHeader('content-type', format === 'svg' ? 'image/svg+xml' : 'image/png');
      res.setHeader('cache-control', 'no-store');
      if (req.query.download) res.setHeader('content-disposition', `attachment; filename="mymusic-coach-folder-${folder.shortId}.${format}"`);
      return res.send(body);
    } catch (error) {
      logger.error({ error, id: req.params.id }, 'Library folder QR code generation failed');
      return res.status(500).send('QR code unavailable');
    }
  });

  // Downloadable files (PDF score/parts) for openly licensed items - same
  // allowlist and cache as the score route above.
  // Audio files of an item - served only from the local copy (before it
  // exists, the resolver points browsers at the source directly).
  // Uploads into our own media store when no external S3 is configured
  // (lib/storage.ts): the browser PUTs the file to the signed link that
  // requestUploadUrl handed out; files are then served read-only by key.
  app.put('/uploads/:token', express.raw({ type: () => true, limit: '150mb' }), async (req, res) => {
    const grant = verifyLocalUploadToken(req.params.token);
    if (!grant) return res.status(403).send('This upload link is invalid or has expired.');
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== grant.contentType.toLowerCase()) return res.status(415).send('Unexpected file type.');
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || body.length === 0) return res.status(400).send('Empty upload.');
    if (body.length > grant.maxBytes) return res.status(413).send('File too large.');
    try {
      await putStoredUpload(grant.key, body, grant.contentType);
      return res.status(200).send('OK');
    } catch (error) {
      logger.error({ error }, 'Upload to the media store failed');
      return res.status(502).send('Upload failed - please try again.');
    }
  });

  app.get('/files/*', async (req, res) => {
    const key = String((req.params as any)[0] ?? '');
    if (!key || key.includes('..')) return res.status(404).send('Not found');
    try {
      return await sendStoredUpload(req, res, key);
    } catch (error: any) {
      if (error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404) return res.status(404).send('Not found');
      logger.error({ error, key }, 'Stored file read failed');
      return res.status(502).send('File temporarily unavailable');
    }
  });

  app.get('/library/items/:id/files/:index.audio', async (req, res) => {
    try {
      const local = await storedMedia(req, 'FILE', Number(req.params.index));
      if (!local) return res.status(404).send('Not found');
      return await sendItemMedia(req, res, local);
    } catch (error) {
      logger.error({ error, id: req.params.id, index: req.params.index }, 'Library audio file failed');
      return res.status(502).send('File temporarily unavailable');
    }
  });

  // Restored versions of a recording's side or track (lib/audioRestoration.ts):
  // <index> is the position in LibraryItem.files, or a Gallica track's page.
  app.get('/library/items/:id/files/:index/:level(mild|medium|strong).mp3', async (req, res) => {
    try {
      const fileIndex = Number(req.params.index);
      if (!libraryMediaStoreConfigured() || !Number.isInteger(fileIndex)) return res.status(404).send('Not found');
      const row = await prisma.libraryAudioRestoration.findUnique({
        where: { itemId_fileIndex_level: { itemId: req.params.id, fileIndex, level: req.params.level.toUpperCase() } },
        select: { sha256: true, item: { select: { id: true, hiddenAt: true, visibility: true } } },
      });
      if (!row || !mediaRequestAllowed(row.item, req.query.t)) return res.status(404).send('Not found');
      return await sendLibraryObject(req, res, row.sha256, { private: isPrivateItem(row.item) });
    } catch (error) {
      logger.error({ error, id: req.params.id, index: req.params.index, level: req.params.level }, 'Restored audio failed');
      return res.status(502).send('File temporarily unavailable');
    }
  });

  app.get('/library/items/:id/files/:index.pdf', async (req, res) => {
    try {
      const index = Number(req.params.index);
      const local = await storedMedia(req, 'FILE', index);
      if (local) return await sendItemMedia(req, res, local);
      const item = await prisma.libraryItem.findUnique({ where: { id: req.params.id }, select: { files: true, hiddenAt: true, visibility: true } });
      const file = Array.isArray(item?.files) && Number.isInteger(index) ? (item!.files as any[])[index] : null;
      const allowed = file?.sourceUrl && (isAllowedScoreSource(file.sourceUrl) || file.sourceUrl.startsWith(MUTOPIA_FTP_PREFIX));
      if (!item || item.hiddenAt || isPrivateItem(item) || !allowed || file.contentType !== 'application/pdf') {
        return res.status(404).send('Not found');
      }
      const bytes = await fetchScoreBytes(file.sourceUrl);
      res.setHeader('content-type', 'application/pdf');
      res.setHeader('content-disposition', 'inline');
      res.setHeader('cache-control', 'public, max-age=31536000, immutable');
      return res.send(bytes);
    } catch (error) {
      logger.error({ error, id: req.params.id, index: req.params.index }, 'Library file fetch failed');
      return res.status(502).send('File temporarily unavailable');
    }
  });

  // Gallica scans/recordings - served ONLY from the local copy made at
  // import time (lib/libraryMirror.ts). Visitors never make our server call
  // Gallica: BnF blocks IPs that send unattended bursts.
  app.get('/library/items/:id/pages.json', async (req, res) => {
    try {
      const item = await prisma.libraryItem.findUnique({
        where: { id: req.params.id },
        select: { title: true, permalink: true, hiddenAt: true, source: true, mirroredAt: true, category: true, restoreProfile: true, visibility: true },
      });
      if (!item || item.hiddenAt || isPrivateItem(item) || item.source !== 'BNF' || !item.mirroredAt || !libraryMediaStoreConfigured()) {
        return res.status(404).send('Not found');
      }
      const audio = item.category === 'AUDIO_RECORDING';
      const media = await prisma.libraryItemMedia.findMany({
        where: { itemId: req.params.id, kind: audio ? 'TRACK' : 'PAGE' },
        orderBy: { position: 'asc' },
        select: { position: true, label: true },
      });
      const base = `/api/library/items/${req.params.id}`;
      // A recording's tracks with their noise-reduction versions, once made.
      const restored = new Map<number, unknown>();
      if (audio) {
        for (const row of media) restored.set(row.position, await restoredVersions(prisma, req.params.id, row.position, item.restoreProfile ?? null));
      }
      res.setHeader('cache-control', 'public, max-age=3600');
      return res.json({
        title: item.title,
        permalink: item.permalink,
        pages: media.map((row: { position: number; label: string | null }) => ({
          pageNumber: row.position,
          label: row.label ?? null,
          imageUrl: `${base}/pages/${row.position}.jpg`,
          audioUrl: audio ? `${base}/tracks/${row.position}.mp3` : null,
          restored: restored.get(row.position) ?? null,
        })),
      });
    } catch (error) {
      logger.error({ error, id: req.params.id }, 'Library page list failed');
      return res.status(500).send('Temporarily unavailable');
    }
  });

  app.get('/library/items/:id/pages/:page.jpg', async (req, res) => {
    try {
      const local = await storedMedia(req, 'PAGE', Number(req.params.page));
      if (!local) return res.status(404).send('Not found');
      return await sendItemMedia(req, res, local);
    } catch (error) {
      logger.error({ error, id: req.params.id, page: req.params.page }, 'Library page image failed');
      return res.status(502).send('Temporarily unavailable');
    }
  });

  app.get('/library/items/:id/tracks/:page.mp3', async (req, res) => {
    try {
      const local = await storedMedia(req, 'TRACK', Number(req.params.page));
      if (!local) return res.status(404).send('Not found');
      return await sendItemMedia(req, res, local);
    } catch (error) {
      logger.error({ error, id: req.params.id, page: req.params.page }, 'Library audio track failed');
      return res.status(502).send('Temporarily unavailable');
    }
  });

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (_req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({ status: 'ready' });
    } catch (error) {
      logger.warn({ error }, 'Database readiness check failed');
      res.status(503).json({ status: 'not-ready' });
    }
  });

  const server = new ApolloServer<GraphQLContext>({ schema });
  await server.start();
  app.use('/graphql', expressMiddleware(server, {
    context: async ({ req }) => {
      try {
        const user = await resolveRequestUser(req, prisma, (diagnostic) => {
          logger.warn({ auth: diagnostic }, 'Keycloak access token was rejected');
        });
        if (req.headers.authorization?.startsWith('Bearer ') && !user) {
          logger.warn('Bearer token did not resolve to an application user');
        }
        // Fresh loaders per request - see loaders.ts for why these must
        // never be reused/cached across requests.
        return { prisma, user, req, loaders: createLoaders(prisma) };
      } catch (error) {
        logger.error({ err: error }, 'Authenticated user provisioning failed');
        throw error;
      }
    },
  }));

  const port = Number(process.env.PORT ?? 4000);
  httpServer.listen(port, '0.0.0.0', () => logger.info({ port }, 'API server listening'));

  // Fill in any missing Library card thumbnails shortly after start (a
  // no-op query when none are missing), so imported items never wait for
  // an admin click. Delayed to keep startup and readiness fast.
  setTimeout(() => {
    prisma.libraryItem
      .count({ where: { thumbnailUrl: null, hiddenAt: null, source: { in: ['OPENSCORE', 'MUTOPIA', 'INTERNET_ARCHIVE'] } } })
      .then((missing: number) => (missing > 0 ? startLibraryImport(prisma, 'THUMBNAILS') : null))
      .catch((error: unknown) => logger.warn({ error }, 'Thumbnail backfill on startup skipped'));
  }, 60_000).unref();

  // Keep the local media copies complete without anyone clicking: resume the
  // mirror shortly after start and hourly (a no-op when nothing is pending or
  // a run is still going; Gallica stays paused while it refuses us).
  const resumeMirror = () => {
    if (!libraryMediaStoreConfigured()) return;
    libraryMirrorPending(prisma)
      .then((pending: number) => (pending > 0 ? startLibraryImport(prisma, 'MIRROR') : null))
      .catch((error: unknown) => logger.warn({ error }, 'Library mirror resume skipped'));
  };
  setTimeout(resumeMirror, 90_000).unref();
  // Recording <-> score links (lib/libraryWorkLinks.ts): recomputed after
  // every import, and once after start so matcher changes take effect.
  setTimeout(() => relinkLibraryWorksSoon(prisma), 120_000).unref();
  setInterval(resumeMirror, 60 * 60 * 1000).unref();
  scheduleNightlyLibraryImports(prisma);
  scheduleMembershipSettlement(prisma);
  scheduleSupportAutomation(prisma);
  scheduleRecordingPurge(prisma);
  // Storage plans that ended above the free space (lib/storageGrace.ts).
  scheduleStorageGrace(prisma);
  scheduleCapacityWarnings(prisma, () => process.env.FRONTEND_URL ?? 'https://mymusic.coach');
  scheduleShippingBookings(prisma);
  // Prepaid drop-off labels of paid orders (lib/digitisationDropOff.ts).
  scheduleDropOffLabels(prisma);
}

async function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down');
  await prisma.$disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

main().catch(async (error) => {
  logger.error(error, 'Fatal startup error');
  await prisma.$disconnect();
  process.exit(1);
});
