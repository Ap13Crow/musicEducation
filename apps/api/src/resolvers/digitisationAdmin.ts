import { createHmac, timingSafeEqual } from 'crypto';
import { GraphQLError } from 'graphql';
import { requireRole } from '../middleware/auth.js';
import type { GraphQLContext } from '../types.js';
import { auditAdminChange } from '../lib/adminAudit.js';
import { LabInputError, labIsComplete, validateLabInput } from '../lib/digitisationLabs.js';
import {
  CREDENTIAL_MODES,
  LOGISTICS_PROVIDERS,
  activeMode,
  checkKeyForMode,
  modeSettingKey,
  providerDefinition,
  testLogisticsKey,
  type CredentialMode,
  type LogisticsProvider,
} from '../lib/logisticsCredentials.js';
import { SecretBoxError, decryptSecret, encryptSecret, lastFour, secretBoxConfigured } from '../lib/secretBox.js';
import {
  MAX_POLICY_MARKDOWN,
  MAX_POLICY_PDF_BYTES,
  POLICY_KINDS,
  currentPolicy,
  isPdf,
  isPolicyKind,
  policyLabel,
  upcomingPolicy,
} from '../lib/policyDocuments.js';
import {
  EMAIL_TEMPLATES,
  EMAIL_TEMPLATE_SETTING_PREFIX,
  EmailTemplateError,
  resolveEmailTemplate,
  templateDefinition,
  validateEmailTemplate,
} from '../lib/digitisationEmailTemplates.js';
import { deleteStoredUpload, readStoredUpload, storeLibraryObject } from '../lib/libraryMediaStore.js';
import { isOwnedUploadUrl, localKeyFromUrl } from '../lib/storage.js';
import { logger } from '../utils/logger.js';

// Admin > Digitisation back office (docs/plans/digitisation-service.md,
// slice 5b): labs and delivery, courier API keys, versioned policy
// documents, copyright settings, e-mail texts and the audit log. Every
// change is written to AdminAuditLog. The public part is
// digitisationPolicies (the documents customers read and accept).

type Prisma = GraphQLContext['prisma'];

const badInput = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};
const notFound = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'NOT_FOUND' } });
};

async function userNames(prisma: Prisma, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))] as string[];
  if (unique.length === 0) return new Map();
  const users = await prisma.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, email: true, profile: { select: { displayName: true } } },
  });
  return new Map(users.map((user: any) => [user.id, user.profile?.displayName ?? user.email]));
}

// ── Policy files ────────────────────────────────────────────────────────────
// Published PDFs are public at /api/digitisation/policies/<id>/file. A
// draft's PDF needs a short-lived signed link (?t=<exp>.<sig>) that only
// admins get, so drafts can be previewed but not found.
const POLICY_LINK_TTL_SECONDS = 2 * 60 * 60;

function policySignature(id: string, exp: number): string {
  return createHmac('sha256', process.env.JWT_SECRET ?? '').update(`policy-draft:${id}:${exp}`).digest('base64url');
}

export function verifyPolicyToken(id: string, token: unknown, now = Date.now()): boolean {
  if (typeof token !== 'string' || !process.env.JWT_SECRET) return false;
  const [expText, signature] = token.split('.');
  const exp = Number(expText);
  if (!Number.isInteger(exp) || exp * 1000 < now || !signature) return false;
  const expected = Buffer.from(policySignature(id, exp));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function policyFileUrl(doc: { id: string; format: string; fileSha256?: string | null; publishedAt?: Date | null }): string | null {
  if (doc.format !== 'PDF' || !doc.fileSha256) return null;
  const base = `/api/digitisation/policies/${doc.id}/file`;
  if (doc.publishedAt) return base;
  const exp = Math.floor(Date.now() / 1000) + POLICY_LINK_TTL_SECONDS;
  return `${base}?t=${exp}.${policySignature(doc.id, exp)}`;
}

function presentPolicy(doc: any, names?: Map<string, string>) {
  return {
    id: doc.id,
    kind: doc.kind,
    kindLabel: policyLabel(doc.kind),
    version: doc.version,
    title: doc.title,
    format: doc.format,
    body: doc.format === 'MARKDOWN' ? doc.body ?? '' : null,
    fileName: doc.fileName ?? null,
    fileUrl: policyFileUrl(doc),
    effectiveAt: doc.effectiveAt,
    publishedAt: doc.publishedAt ?? null,
    createdAt: doc.createdAt,
    createdBy: names && doc.createdById ? names.get(doc.createdById) ?? null : null,
  };
}

// ── Rights settings ─────────────────────────────────────────────────────────
const RIGHTS_SETTINGS = {
  historicCutoffYear: { key: 'library.historicRecordingsCutoffYear', fallback: '1925' },
  composerDeathYears: { key: 'digitisation.rights.composerDeathYears', fallback: '71' },
  commercialCdFromYear: { key: 'digitisation.rights.commercialCdFromYear', fallback: '1982' },
  moderationRequired: { key: 'digitisation.rights.moderationRequired', fallback: 'true' },
} as const;

async function readRightsSettings(prisma: Prisma) {
  const keys = Object.values(RIGHTS_SETTINGS).map((entry) => entry.key);
  const rows = await prisma.adminSetting.findMany({ where: { key: { in: keys } } });
  const value = (name: keyof typeof RIGHTS_SETTINGS) =>
    rows.find((row: any) => row.key === RIGHTS_SETTINGS[name].key)?.value ?? RIGHTS_SETTINGS[name].fallback;
  return {
    historicCutoffYear: Number(value('historicCutoffYear')),
    composerDeathYears: Number(value('composerDeathYears')),
    commercialCdFromYear: Number(value('commercialCdFromYear')),
    moderationRequired: value('moderationRequired') !== 'false',
  };
}

// ── Credentials ─────────────────────────────────────────────────────────────
function asProvider(provider: unknown): LogisticsProvider {
  if (!providerDefinition(String(provider))) badInput('Unknown logistics provider.');
  return String(provider) as LogisticsProvider;
}
function asMode(mode: unknown): CredentialMode {
  if (!CREDENTIAL_MODES.includes(mode as CredentialMode)) badInput('The mode is TEST or LIVE.');
  return mode as CredentialMode;
}

function presentCredential(row: any, names: Map<string, string>) {
  return {
    provider: row.provider,
    mode: row.mode,
    last4: row.last4,
    hasWebhookSecret: Boolean(row.webhookCiphertext),
    lastTestedAt: row.lastTestedAt ?? null,
    lastTestOk: row.lastTestOk ?? null,
    lastTestMessage: row.lastTestMessage ?? null,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedById ? names.get(row.updatedById) ?? null : null,
  };
}

function presentLab(lab: any, names?: Map<string, string>) {
  return {
    ...lab,
    parcelPresets: Array.isArray(lab.parcelPresets) ? lab.parcelPresets : [],
    complete: labIsComplete(lab),
    updatedBy: names && lab.updatedById ? names.get(lab.updatedById) ?? null : null,
  };
}

export const digitisationAdminResolvers = {
  Query: {
    async digitisationLabs(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const labs = await prisma.digitisationLab.findMany({ orderBy: { code: 'asc' } });
      const names = await userNames(prisma, labs.map((lab: any) => lab.updatedById));
      return labs.map((lab: any) => presentLab(lab, names));
    },

    async logisticsProviders(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const rows = await prisma.integrationCredential.findMany({ orderBy: [{ provider: 'asc' }, { mode: 'asc' }] });
      const names = await userNames(prisma, rows.map((row: any) => row.updatedById));
      return Promise.all(
        LOGISTICS_PROVIDERS.map(async (definition) => ({
          provider: definition.provider,
          label: definition.label,
          activeMode: await activeMode(prisma, definition.provider),
          encryptionConfigured: secretBoxConfigured(),
          environmentKeys: CREDENTIAL_MODES.filter((mode) => Boolean(process.env[definition.env[mode]]?.trim())),
          webhookUrl: '/api/webhooks/easypost',
          credentials: rows.filter((row: any) => row.provider === definition.provider).map((row: any) => presentCredential(row, names)),
        })),
      );
    },

    // Public: the current version of every document (links in the
    // configurator; checkout records which ones the customer accepted).
    async digitisationPolicies(_: unknown, __: unknown, { prisma }: GraphQLContext) {
      const now = new Date();
      const published = await prisma.policyDocument.findMany({ where: { publishedAt: { not: null, lte: now }, effectiveAt: { lte: now } } });
      return POLICY_KINDS.map((entry) => currentPolicy(published, entry.kind, now))
        .filter(Boolean)
        .map((doc) => presentPolicy(doc));
    },

    async digitisationPolicy(_: unknown, { kind }: { kind: string }, { prisma }: GraphQLContext) {
      if (!isPolicyKind(kind)) return null;
      const now = new Date();
      const published = await prisma.policyDocument.findMany({ where: { kind, publishedAt: { not: null, lte: now }, effectiveAt: { lte: now } } });
      const doc = currentPolicy(published, kind, now);
      return doc ? presentPolicy(doc) : null;
    },

    // Admin: every kind with its versions (drafts included), newest first.
    async policyDocumentKinds(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const docs = await prisma.policyDocument.findMany({ orderBy: [{ kind: 'asc' }, { version: 'desc' }] });
      const names = await userNames(prisma, docs.map((doc: any) => doc.createdById));
      const now = new Date();
      return POLICY_KINDS.map((entry) => {
        const versions = docs.filter((doc: any) => doc.kind === entry.kind);
        const current = currentPolicy(versions, entry.kind, now);
        const upcoming = upcomingPolicy(versions, entry.kind, now);
        return {
          kind: entry.kind,
          label: entry.label,
          required: entry.required,
          currentId: current?.id ?? null,
          upcomingId: upcoming?.id ?? null,
          versions: versions.map((doc: any) => presentPolicy(doc, names)),
        };
      });
    },

    async digitisationRightsSettings(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return readRightsSettings(prisma);
    },

    async digitisationEmailTemplates(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const rows = await prisma.adminSetting.findMany({ where: { key: { startsWith: EMAIL_TEMPLATE_SETTING_PREFIX } } });
      // PICKUP_BOOKED only served orders from before drop-off shipping (none exist).
      return EMAIL_TEMPLATES.filter((definition) => definition.kind !== 'PICKUP_BOOKED').map((definition) => {
        const stored = rows.find((row: any) => row.key === `${EMAIL_TEMPLATE_SETTING_PREFIX}${definition.kind}`)?.value;
        return {
          kind: definition.kind,
          label: definition.label,
          placeholders: definition.placeholders,
          defaultSubject: definition.subject,
          defaultIntro: definition.intro,
          ...resolveEmailTemplate(definition.kind, stored),
        };
      });
    },

    async adminAuditLog(_: unknown, { area, limit = 100 }: { area?: string | null; limit?: number }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const rows = await prisma.adminAuditLog.findMany({
        where: area ? { area: { startsWith: area } } : undefined,
        orderBy: { createdAt: 'desc' },
        take: Math.min(Math.max(Math.trunc(limit) || 100, 1), 500),
      });
      const names = await userNames(prisma, rows.map((row: any) => row.actorId));
      return rows.map((row: any) => ({
        id: row.id,
        area: row.area,
        action: row.action,
        target: row.target,
        before: row.before == null ? null : JSON.stringify(row.before),
        after: row.after == null ? null : JSON.stringify(row.after),
        createdAt: row.createdAt,
        actor: row.actorId ? names.get(row.actorId) ?? 'unknown user' : 'system',
      }));
    },
  },

  Mutation: {
    async updateDigitisationLab(_: unknown, { code, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const lab = await prisma.digitisationLab.findUnique({ where: { code } });
      if (!lab) notFound('Unknown lab.');
      let data;
      try {
        // Pickup-era fields the admin form no longer sends keep their stored values.
        const legacy = { routingCountries: lab!.routingCountries, pickupDays: lab!.pickupDays, pickupLeadDays: lab!.pickupLeadDays, inboundServices: lab!.inboundServices, returnServices: lab!.returnServices };
        const given = Object.fromEntries(Object.entries(input ?? {}).filter(([, value]) => value !== undefined && value !== null));
        data = validateLabInput(lab!.country, { ...legacy, ...given } as any);
      } catch (error) {
        if (error instanceof LabInputError) badInput(error.message);
        throw error;
      }
      const updated = await prisma.digitisationLab.update({ where: { code }, data: { ...data!, updatedById: user!.id } });
      const { updatedAt: _a, updatedById: _b, ...before } = lab as any;
      const { updatedAt: _c, updatedById: _d, ...after } = updated as any;
      await auditAdminChange(prisma, user!.id, { area: 'digitisation.labs', action: 'update', target: code, before, after });
      return presentLab(updated);
    },

    async saveIntegrationCredential(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const provider = asProvider(input?.provider);
      const mode = asMode(input?.mode);
      const apiKey = String(input?.apiKey ?? '').trim();
      const webhookSecret = input?.webhookSecret == null ? undefined : String(input.webhookSecret).trim();
      const existing = await prisma.integrationCredential.findUnique({ where: { provider_mode: { provider, mode } } });
      if (!apiKey && !existing) badInput('Enter the API key.');
      if (apiKey) {
        if (apiKey.length < 10 || apiKey.length > 500 || /\s/.test(apiKey)) badInput('That does not look like an API key.');
        const mismatch = checkKeyForMode(provider, mode, apiKey);
        if (mismatch) badInput(mismatch);
      }
      if (webhookSecret && webhookSecret.length > 500) badInput('The webhook secret is too long.');
      let data: any;
      try {
        data = {
          ...(apiKey ? { secretCiphertext: encryptSecret(apiKey), last4: lastFour(apiKey), lastTestedAt: null, lastTestOk: null, lastTestMessage: null } : {}),
          ...(webhookSecret !== undefined ? { webhookCiphertext: webhookSecret ? encryptSecret(webhookSecret) : null } : {}),
          updatedById: user!.id,
        };
      } catch (error) {
        if (error instanceof SecretBoxError) badInput(error.message);
        throw error;
      }
      const saved = existing
        ? await prisma.integrationCredential.update({ where: { id: existing.id }, data })
        : await prisma.integrationCredential.create({ data: { provider, mode, ...data } });
      await auditAdminChange(prisma, user!.id, {
        area: 'digitisation.logistics',
        action: existing ? 'replace-key' : 'add-key',
        target: `${provider} ${mode}`,
        before: existing ? { last4: existing.last4, webhookSecret: Boolean(existing.webhookCiphertext) } : undefined,
        after: { last4: saved.last4, webhookSecret: Boolean(saved.webhookCiphertext) },
      });
      return presentCredential(saved, await userNames(prisma, [saved.updatedById]));
    },

    async deleteIntegrationCredential(_: unknown, { provider, mode }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const existing = await prisma.integrationCredential.findUnique({ where: { provider_mode: { provider: asProvider(provider), mode: asMode(mode) } } });
      if (!existing) return false;
      await prisma.integrationCredential.delete({ where: { id: existing.id } });
      await auditAdminChange(prisma, user!.id, {
        area: 'digitisation.logistics',
        action: 'delete-key',
        target: `${provider} ${mode}`,
        before: { last4: existing.last4 },
      });
      return true;
    },

    async setLogisticsMode(_: unknown, { provider, mode }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const checkedProvider = asProvider(provider);
      const checkedMode = asMode(mode);
      const before = await activeMode(prisma, checkedProvider);
      await prisma.adminSetting.upsert({
        where: { key: modeSettingKey(checkedProvider) },
        create: { key: modeSettingKey(checkedProvider), value: checkedMode },
        update: { value: checkedMode },
      });
      await auditAdminChange(prisma, user!.id, { area: 'digitisation.logistics', action: 'set-mode', target: checkedProvider, before, after: checkedMode });
      return checkedMode;
    },

    async testIntegrationCredential(_: unknown, { provider, mode }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const checkedProvider = asProvider(provider);
      const checkedMode = asMode(mode);
      const stored = await prisma.integrationCredential.findUnique({ where: { provider_mode: { provider: checkedProvider, mode: checkedMode } } });
      let apiKey: string | undefined;
      try {
        apiKey = stored ? decryptSecret(stored.secretCiphertext) : process.env[providerDefinition(checkedProvider)!.env[checkedMode]]?.trim();
      } catch (error) {
        if (error instanceof SecretBoxError) return { ok: false, message: error.message, testedAt: new Date() };
        throw error;
      }
      if (!apiKey) return { ok: false, message: `No ${checkedMode.toLowerCase()} key is configured.`, testedAt: new Date() };
      const result = await testLogisticsKey(checkedProvider, apiKey);
      const testedAt = new Date();
      if (stored) {
        await prisma.integrationCredential.update({
          where: { id: stored.id },
          data: { lastTestedAt: testedAt, lastTestOk: result.ok, lastTestMessage: result.message },
        });
      }
      return { ...result, testedAt };
    },

    // Creates a new draft version, or edits the given draft. Published
    // versions are never changed.
    async savePolicyDraft(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const kind = String(input?.kind ?? '');
      if (!isPolicyKind(kind)) badInput('Unknown document type.');
      const format = input?.format === 'PDF' ? 'PDF' : 'MARKDOWN';
      const title = String(input?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || policyLabel(kind);
      const effectiveAt = input?.effectiveAt ? new Date(input.effectiveAt) : new Date();
      if (Number.isNaN(effectiveAt.getTime())) badInput('The effective date is not valid.');

      let draft: any = null;
      if (input?.id) {
        draft = await prisma.policyDocument.findUnique({ where: { id: input.id } });
        if (!draft || draft.kind !== kind) notFound('Draft not found.');
        if (draft.publishedAt) badInput('A published version cannot be changed - save a new draft instead.');
      }

      const data: any = { title, format, effectiveAt };
      if (format === 'MARKDOWN') {
        const body = String(input?.body ?? '').replace(/\r\n/g, '\n').trim();
        if (!body) badInput('The document is empty.');
        if (body.length > MAX_POLICY_MARKDOWN) badInput(`The document is too long (at most ${MAX_POLICY_MARKDOWN} characters).`);
        Object.assign(data, { body, fileSha256: null, fileName: null });
      } else if (input?.fileUrl) {
        const key = localKeyFromUrl(String(input.fileUrl));
        if (!key || !isOwnedUploadUrl(String(input.fileUrl), 'POLICY_DOCUMENT', user!.id)) {
          badInput('The PDF must come from requestUploadUrl(purpose: POLICY_DOCUMENT).');
        }
        const { bytes } = await readStoredUpload(key!, MAX_POLICY_PDF_BYTES).catch((error: Error) =>
          badInput(/too large/.test(error.message) ? 'The PDF is larger than 20 MB.' : 'The PDF was not uploaded completely - please upload it again.'),
        );
        if (!isPdf(bytes)) badInput('The file is not a PDF.');
        const fileSha256 = await storeLibraryObject(prisma as any, bytes, 'application/pdf');
        await deleteStoredUpload(key!).catch((error) => logger.warn({ error, key }, 'Uploaded policy copy not removed'));
        const fileName = String(input?.fileName ?? '').replace(/[^\w .()-]/g, '_').slice(-120) || `${kind.toLowerCase()}.pdf`;
        Object.assign(data, { fileSha256, fileName, body: null });
      } else if (!draft?.fileSha256 || draft.format !== 'PDF') {
        badInput('Upload the PDF.');
      }

      const saved = draft
        ? await prisma.policyDocument.update({ where: { id: draft.id }, data })
        : await prisma.policyDocument.create({
            data: {
              ...data,
              kind,
              version: ((await prisma.policyDocument.aggregate({ where: { kind }, _max: { version: true } }))._max.version ?? 0) + 1,
              createdById: user!.id,
            },
          });
      await auditAdminChange(prisma, user!.id, {
        area: 'digitisation.policies',
        action: draft ? 'edit-draft' : 'new-draft',
        target: `${kind} v${saved.version}`,
        after: { title: saved.title, format: saved.format, effectiveAt: saved.effectiveAt, fileSha256: saved.fileSha256, length: saved.body?.length ?? null },
      });
      return presentPolicy(saved, await userNames(prisma, [saved.createdById]));
    },

    async publishPolicyDocument(_: unknown, { id, effectiveAt }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const draft = await prisma.policyDocument.findUnique({ where: { id } });
      if (!draft) notFound('Document not found.');
      if (draft!.publishedAt) badInput('This version is already published.');
      const now = new Date();
      let effective = effectiveAt ? new Date(effectiveAt) : draft!.effectiveAt;
      if (Number.isNaN(effective.getTime())) badInput('The effective date is not valid.');
      if (effective < now) effective = now;
      const published = await prisma.policyDocument.update({ where: { id }, data: { publishedAt: now, effectiveAt: effective } });
      await auditAdminChange(prisma, user!.id, {
        area: 'digitisation.policies',
        action: 'publish',
        target: `${draft!.kind} v${draft!.version}`,
        after: { effectiveAt: effective },
      });
      return presentPolicy(published, await userNames(prisma, [published.createdById]));
    },

    async deletePolicyDraft(_: unknown, { id }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const draft = await prisma.policyDocument.findUnique({ where: { id } });
      if (!draft) return false;
      if (draft.publishedAt) badInput('Published versions are kept for the record and cannot be deleted.');
      await prisma.policyDocument.delete({ where: { id } });
      await auditAdminChange(prisma, user!.id, { area: 'digitisation.policies', action: 'delete-draft', target: `${draft.kind} v${draft.version}` });
      return true;
    },

    async updateDigitisationRightsSettings(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const before = await readRightsSettings(prisma);
      const currentYear = new Date().getUTCFullYear();
      const year = (value: unknown, label: string, min: number, max: number) => {
        const n = Math.trunc(Number(value));
        if (!Number.isFinite(n) || n < min || n > max) badInput(`${label} must be between ${min} and ${max}.`);
        return n;
      };
      const after = {
        historicCutoffYear: year(input?.historicCutoffYear ?? before.historicCutoffYear, 'The recording cutoff year', 1877, currentYear - 50),
        composerDeathYears: year(input?.composerDeathYears ?? before.composerDeathYears, 'Years since the composer died', 50, 120),
        commercialCdFromYear: year(input?.commercialCdFromYear ?? before.commercialCdFromYear, 'The first year of commercial CDs', 1975, currentYear),
        moderationRequired: input?.moderationRequired ?? before.moderationRequired,
      };
      // A release without moderation is not offered yet: every public
      // release must be checked by an admin (plan, slice 6).
      if (after.moderationRequired !== true) badInput('Releases to the public are always moderated for now.');
      await prisma.$transaction(
        (Object.keys(RIGHTS_SETTINGS) as Array<keyof typeof RIGHTS_SETTINGS>).map((name) =>
          prisma.adminSetting.upsert({
            where: { key: RIGHTS_SETTINGS[name].key },
            create: { key: RIGHTS_SETTINGS[name].key, value: String(after[name]) },
            update: { value: String(after[name]) },
          }),
        ),
      );
      await auditAdminChange(prisma, user!.id, { area: 'digitisation.rights', action: 'update', before, after });
      return after;
    },

    async updateDigitisationEmailTemplate(_: unknown, { kind, subject, intro }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      let clean: { subject: string; intro: string };
      try {
        clean = validateEmailTemplate(kind, subject, intro);
      } catch (error) {
        if (error instanceof EmailTemplateError) return badInput(error.message);
        throw error;
      }
      const key = `${EMAIL_TEMPLATE_SETTING_PREFIX}${kind}`;
      const existing = await prisma.adminSetting.findUnique({ where: { key } });
      await prisma.adminSetting.upsert({ where: { key }, create: { key, value: JSON.stringify(clean) }, update: { value: JSON.stringify(clean) } });
      await auditAdminChange(prisma, user!.id, {
        area: 'digitisation.emails',
        action: 'update',
        target: kind,
        before: resolveEmailTemplate(kind, existing?.value),
        after: clean,
      });
      const definition = templateDefinition(kind)!;
      return { kind, label: definition.label, placeholders: definition.placeholders, defaultSubject: definition.subject, defaultIntro: definition.intro, ...clean, isDefault: false };
    },

    async resetDigitisationEmailTemplate(_: unknown, { kind }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const definition = templateDefinition(kind);
      if (!definition) badInput('Unknown e-mail.');
      const key = `${EMAIL_TEMPLATE_SETTING_PREFIX}${kind}`;
      const existing = await prisma.adminSetting.findUnique({ where: { key } });
      if (existing) {
        await prisma.adminSetting.delete({ where: { key } });
        await auditAdminChange(prisma, user!.id, { area: 'digitisation.emails', action: 'reset', target: kind, before: JSON.parse(existing.value) });
      }
      return {
        kind,
        label: definition!.label,
        placeholders: definition!.placeholders,
        defaultSubject: definition!.subject,
        defaultIntro: definition!.intro,
        subject: definition!.subject,
        intro: definition!.intro,
        isDefault: true,
      };
    },
  },
};
