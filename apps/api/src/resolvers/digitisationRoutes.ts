import { GraphQLError } from 'graphql';
import { requireRole } from '../middleware/auth.js';
import type { GraphQLContext } from '../types.js';
import { auditAdminChange } from '../lib/adminAudit.js';
import {
  CHECKS,
  ROUTE_DIRECTIONS,
  RouteInputError,
  evaluateCheck,
  isCrossBorder,
  customsCaseStatus,
  customsCases,
  requiredChecks,
  routeCheckNames,
  routeBlockers,
  routeChecks,
  validateRouteInput,
  type CheckName,
  type Route,
  type RouteDirection,
} from '../lib/digitisationRoutes.js';
import { quoteRoute } from '../lib/digitisationDropOff.js';
import { validateAddress, OrderInputError } from '../lib/digitisationOrders.js';
import { ShippingInputError } from '../lib/digitisationShipping.js';
import { ShippingUnavailableError } from '../lib/digitisationShippingService.js';
import { activeMode } from '../lib/logisticsCredentials.js';

// Admin > Digitisation > Shipping routes (docs/plans/digitisation-service.md,
// "Drop-off shipping"): one route per market and direction, OFF until its
// live checks pass. Changing the account, service or currency of a route
// switches it off and clears its checks: they prove one configuration.
// Changing a customs treatment switches it off and clears the customs
// checks (and the invoice, whose customs lines no longer apply).

type Prisma = GraphQLContext['prisma'];

const badInput = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};

const PRICE_FIELDS = ['provider', 'carrierAccountIds', 'carrier', 'service', 'rateCurrency', 'providerOptions', 'labCode'] as const;

async function findRoute(prisma: Prisma, market: string, direction: string): Promise<Route> {
  if (!ROUTE_DIRECTIONS.includes(direction as RouteDirection)) badInput('Direction must be INBOUND or RETURN.');
  const route = await prisma.digitisationRoute.findUnique({ where: { market_direction: { market: String(market).toUpperCase(), direction } } });
  if (!route) badInput(`No ${direction} route for ${market}.`);
  return route as Route;
}

async function crossBorderOf(prisma: Prisma, route: Route) {
  const lab = await prisma.digitisationLab.findUnique({ where: { code: route.labCode } });
  return { lab, crossBorder: lab ? isCrossBorder(route, lab) : false };
}

async function presentRoute(prisma: Prisma, route: Route) {
  const { lab, crossBorder } = await crossBorderOf(prisma, route);
  const checks = routeChecks(route);
  const required = requiredChecks(route, crossBorder);
  return {
    ...route,
    crossBorder,
    requiredChecks: required,
    checks: routeCheckNames(route, crossBorder).map((name) => ({ name, required: required.includes(name), ...(checks[name] ?? {}), recorded: Boolean(checks[name]) })),
    // Per customs case: open for orders (without / with wet-cleaned records)?
    customsStatus: crossBorder
      ? customsCases(route).map((customsCase) => ({
          customsCase,
          open: customsCaseStatus(route, customsCase, { wetCleaned: false }).open,
          openForWetCleaned: customsCaseStatus(route, customsCase, { wetCleaned: true }).open,
          reason: customsCaseStatus(route, customsCase, { wetCleaned: true }).reason,
        }))
      : [],
    blockers: routeBlockers(route, lab as any),
  };
}

export const digitisationRouteResolvers = {
  Query: {
    async digitisationRoutes(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const routes = await prisma.digitisationRoute.findMany({ orderBy: [{ market: 'asc' }, { direction: 'asc' }] });
      return Promise.all(routes.map((route: any) => presentRoute(prisma, route)));
    },

    // A dry-run quote on a route for a sample customer address: the price
    // and currency the account returns. No label is bought, and it works
    // while the route is off. Uses the EasyPost key of the chosen mode
    // (default: the active one) - LIVE to compare with the carrier portal.
    async previewDigitisationRouteQuote(_: unknown, { market, direction, address, itemCount, declaredValueCents, mode }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      if (mode != null && mode !== 'TEST' && mode !== 'LIVE') badInput('Mode is TEST or LIVE.');
      const useMode = (mode ?? (await activeMode(prisma, 'EASYPOST'))) as 'TEST' | 'LIVE';
      const route = await findRoute(prisma, market, direction);
      const lab = await prisma.digitisationLab.findUnique({ where: { code: route.labCode } });
      if (!lab) badInput(`Lab ${route.labCode} does not exist.`);
      let customer;
      try {
        customer = validateAddress(address, 'Sample address');
      } catch (error) {
        if (error instanceof OrderInputError) badInput(error.message);
        throw error;
      }
      if (customer!.country !== route.market) badInput(`The sample address must be in ${route.market}.`);
      const currency = route.rateCurrency ?? 'USD';
      const count = Math.max(1, Math.min(Math.trunc(Number(itemCount ?? 5)) || 5, 200));
      try {
        const result = await quoteRoute(prisma, {
          userId: user!.id,
          route: { ...route, enabled: true },
          lab: lab as any,
          currency,
          itemCount: count,
          media: [{ sku: 'CASSETTE', quantity: count }],
          customer: customer!,
          declaredValueCents: Math.max(0, Math.trunc(Number(declaredValueCents ?? 10000))),
          mode: useMode,
        });
        const row: any = result.quote ? await prisma.digitisationRateQuote.findUnique({ where: { id: result.quote.id } }) : null;
        return {
          mode: useMode,
          amountCents: result.quote?.rawCents ?? null,
          currency: result.quote?.rawCurrency ?? null,
          carrier: result.quote?.carrier ?? null,
          service: result.quote?.service ?? null,
          carrierAccountId: row?.carrierAccountId ?? null,
          problem: result.problem,
        };
      } catch (error: any) {
        if (error instanceof ShippingInputError || error instanceof ShippingUnavailableError) badInput(error.message);
        throw error;
      }
    },
  },

  Mutation: {
    async updateDigitisationRoute(_: unknown, { market, direction, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const route = await findRoute(prisma, market, direction);
      let data;
      try {
        data = validateRouteInput({ labCode: route.labCode, ...input });
      } catch (error) {
        if (error instanceof RouteInputError) badInput(error.message);
        throw error;
      }
      if (data!.labCode && !(await prisma.digitisationLab.findUnique({ where: { code: data!.labCode } }))) badInput(`Lab ${data!.labCode} does not exist.`);
      const priceChanged = PRICE_FIELDS.some((field) => JSON.stringify((data as any)[field] ?? null) !== JSON.stringify((route as any)[field] ?? null));
      const customsChanged = JSON.stringify(data!.customs ?? {}) !== JSON.stringify(route.customs ?? {});
      const kept = Object.fromEntries(Object.entries(routeChecks(route)).filter(([name]) => !name.startsWith('CUSTOMS_') && name !== 'INVOICE'));
      const reset = priceChanged ? { enabled: false, checks: {} } : customsChanged ? { enabled: false, checks: kept } : {};
      const updated = await prisma.digitisationRoute.update({
        where: { id: route.id },
        data: { ...(data as any), ...reset, updatedById: user!.id },
      });
      await auditAdminChange(prisma, user!.id, {
        area: 'digitisation.routes',
        action: priceChanged ? 'route-reconfigured' : customsChanged ? 'route-customs-changed' : 'route-updated',
        target: route.id,
        before: JSON.stringify({ ...route, checks: undefined }),
        after: JSON.stringify({ ...updated, checks: undefined }),
      });
      return presentRoute(prisma, updated);
    },

    // The evidence of one live check (rate vs carrier portal, printable
    // label, drop-off scan, final invoice). Whether it passed is computed
    // from the evidence.
    async recordDigitisationRouteCheck(_: unknown, { market, direction, check, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const route = await findRoute(prisma, market, direction);
      if (!CHECKS.includes(check)) badInput(`Unknown check ${check}.`);
      const { crossBorder } = await crossBorderOf(prisma, route);
      let result;
      try {
        result = evaluateCheck(route, check as CheckName, input ?? {}, { by: user!.id, crossBorder });
      } catch (error) {
        if (error instanceof RouteInputError) badInput(error.message);
        throw error;
      }
      const checks = { ...routeChecks(route), [check]: result };
      // A failed required check switches the route off.
      const off = !result!.passed && requiredChecks(route, crossBorder).includes(check as CheckName);
      const updated = await prisma.digitisationRoute.update({ where: { id: route.id }, data: { checks: checks as any, ...(off ? { enabled: false } : {}), updatedById: user!.id } });
      await auditAdminChange(prisma, user!.id, { area: 'digitisation.routes', action: `check-${String(check).toLowerCase()}`, target: route.id, before: null, after: JSON.stringify(result) });
      return presentRoute(prisma, updated);
    },

    // The per-route launch and rollback switch. On only without blockers;
    // off always works (orders already paid keep their quoted label).
    async setDigitisationRouteEnabled(_: unknown, { market, direction, enabled }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const route = await findRoute(prisma, market, direction);
      if (enabled) {
        const lab = await prisma.digitisationLab.findUnique({ where: { code: route.labCode } });
        const blockers = routeBlockers(route, lab as any);
        if (blockers.length) badInput(`${route.market} ${route.direction} cannot be switched on: ${blockers.join(' ')}`);
      }
      const updated = await prisma.digitisationRoute.update({ where: { id: route.id }, data: { enabled: Boolean(enabled), updatedById: user!.id } });
      if (route.enabled !== Boolean(enabled)) {
        await auditAdminChange(prisma, user!.id, { area: 'digitisation.routes', action: enabled ? 'route-on' : 'route-off', target: route.id, before: String(route.enabled), after: String(Boolean(enabled)) });
      }
      return presentRoute(prisma, updated);
    },
  },
};
