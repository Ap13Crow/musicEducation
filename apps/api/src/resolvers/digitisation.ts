import { GraphQLError } from 'graphql';
import { requireRole } from '../middleware/auth.js';
import type { GraphQLContext } from '../types.js';
import { auditAdminChange } from '../lib/adminAudit.js';
import {
  DIGITISATION_COUNTRIES,
  DIGITISATION_CURRENCIES,
  DIGITISATION_SKUS,
  QuoteError,
  computeQuote,
  parseRules,
  priceTable,
  validatePriceRows,
} from '../lib/digitisationPricing.js';

// Digitisation service: the public offer and quote for the /library/digitise
// configurator (no sign-in needed), and the admin's versioned price list.
// docs/plans/digitisation-service.md, slices 2 and 5b.

type Prisma = GraphQLContext['prisma'];

const badInput = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};

// Until an admin switches the service on (AdminSetting digitisation.enabled
// = "true"), /library/digitise is a preview for admins only.
export const DIGITISATION_ENABLED_KEY = 'digitisation.enabled';
export async function digitisationEnabled(prisma: Prisma): Promise<boolean> {
  const setting = await prisma.adminSetting.findUnique({ where: { key: DIGITISATION_ENABLED_KEY } });
  return setting?.value === 'true';
}

// The newest price list, which every new quote uses.
export async function currentPriceList(prisma: Prisma) {
  const version = await prisma.digitisationPriceVersion.findFirst({
    orderBy: { createdAt: 'desc' },
    include: { prices: true },
  });
  if (!version) throw new GraphQLError('The digitisation service has no price list yet.', { extensions: { code: 'SERVICE_UNAVAILABLE' } });
  return { version, rules: parseRules(version.rules), table: priceTable(version.prices) };
}

export async function quoteOrder(prisma: Prisma, input: any) {
  const list = await currentPriceList(prisma);
  try {
    return { ...computeQuote(input ?? {}, list.table, list.rules), priceVersionId: list.version.id };
  } catch (error) {
    if (error instanceof QuoteError) return badInput(error.message);
    throw error;
  }
}

function presentOffer(version: { id: string; createdAt: Date; note?: string | null; prices: any[] }, rules: ReturnType<typeof parseRules>) {
  return {
    priceVersionId: version.id,
    publishedAt: version.createdAt,
    note: version.note ?? null,
    countries: DIGITISATION_COUNTRIES,
    rules,
    skus: DIGITISATION_SKUS.map((entry) => ({
      sku: entry.sku,
      kind: entry.kind,
      label: entry.label,
      description: entry.description,
      appliesTo: 'appliesTo' in entry ? entry.appliesTo : null,
      prices: DIGITISATION_CURRENCIES.flatMap((currency) => {
        const row = version.prices.find((price: any) => price.sku === entry.sku && price.currency === currency);
        return row ? [{ currency, amountCents: row.amountCents, active: row.active }] : [];
      }),
    })),
  };
}

export const digitisationResolvers = {
  Query: {
    // Public: what we digitise and what it costs, in every currency.
    async digitisationOffer(_: unknown, __: unknown, { prisma }: GraphQLContext) {
      const [{ version, rules }, enabled] = await Promise.all([currentPriceList(prisma), digitisationEnabled(prisma)]);
      const offer = presentOffer(version, rules);
      // Visitors never see switched-off SKUs or prices.
      return { ...offer, enabled, skus: offer.skus.map((sku) => ({ ...sku, prices: sku.prices.filter((price) => price.active) })) };
    },

    // Public: the exact price of a basket, computed on the server.
    async digitisationQuote(_: unknown, { input }: any, { prisma }: GraphQLContext) {
      return quoteOrder(prisma, input);
    },

    // Admin: every published price list, newest first, with its full prices.
    async digitisationPriceVersions(_: unknown, { limit = 20 }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const versions = await prisma.digitisationPriceVersion.findMany({
        orderBy: { createdAt: 'desc' },
        take: Math.min(Math.max(Math.trunc(limit) || 20, 1), 100),
        include: { prices: true },
      });
      const authorIds = [...new Set(versions.map((version: any) => version.createdById).filter(Boolean))] as string[];
      const authors = authorIds.length
        ? await prisma.user.findMany({ where: { id: { in: authorIds } }, select: { id: true, email: true, profile: { select: { displayName: true } } } })
        : [];
      const nameOf = new Map(authors.map((author: any) => [author.id, author.profile?.displayName ?? author.email]));
      return versions.map((version: any) => ({
        ...presentOffer(version, parseRules(version.rules)),
        enabled: null,
        createdBy: version.createdById ? nameOf.get(version.createdById) ?? null : null,
      }));
    },
  },

  Mutation: {
    // Admin: publish a new price list. Earlier versions stay untouched, so
    // orders quoted on them keep their prices.
    async publishDigitisationPriceList(_: unknown, { input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const rows = (input?.prices ?? []).map((row: any) => ({
        sku: String(row.sku),
        currency: String(row.currency),
        amountCents: Number(row.amountCents),
        active: row.active !== false,
      }));
      if (rows.length === 0) badInput('The price list is empty.');
      try {
        validatePriceRows(rows);
      } catch (error) {
        if (error instanceof QuoteError) badInput(error.message);
        throw error;
      }
      const rules = parseRules(input?.rules ?? {});
      const note = String(input?.note ?? '').trim().slice(0, 500) || null;
      const version = await prisma.digitisationPriceVersion.create({
        data: { rules, note, createdById: user!.id, prices: { create: rows } },
        include: { prices: true },
      });
      await auditAdminChange(prisma, user!.id, {
        area: 'digitisation.prices',
        action: 'publish',
        target: version.id,
        after: { note, rules, prices: rows.length },
      });
      return { ...presentOffer(version, rules), enabled: null, createdBy: null };
    },
  },
};
