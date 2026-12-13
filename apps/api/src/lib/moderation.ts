import { checkLinks, extractLinks, runContentFilter, type FilterContext, type FilterOutcome, type FilterReason, type FilterResult } from './contentFilter.js';

// The blog's content filter, both stages (docs/plans/blog.md):
//  1. regex rules in this process (lib/contentFilter.ts) - instant; the only
//     stage that can refuse a text;
//  2. the moderation service (apps/moderation, Python): an open-source
//     toxicity classifier on our own CPU, plus where links really lead.
//     It can only hold a text for an admin.
// Without MODERATION_URL (development, tests) stage 2 is off. When it is
// set but the service does not answer, texts with outside links are held:
// nothing with a link goes live unchecked.

export const MODERATION_THRESHOLD_KEY = 'blog.moderation.holdThreshold';
export const DEFAULT_HOLD_THRESHOLD = 0.8;
export const THRESHOLD_RANGE = { min: 0.5, max: 0.99 } as const;

const RANK: Record<FilterOutcome, number> = { ALLOW: 0, HOLD: 1, BLOCK: 2 };
const MAX_LINKS = 5;
const TIMEOUT_MS = Number(process.env.MODERATION_TIMEOUT_MS ?? 10_000);

export const UNAVAILABLE_REASON: FilterReason = {
  code: 'CHECK_UNAVAILABLE',
  outcome: 'HOLD',
  message: 'Our automatic check is not available right now, so texts with links to other websites are checked by an admin first.',
};

export type ServiceLink = { url: string; finalUrl: string; hops: string[]; error: string | null };
export type ServiceAnswer = {
  outcome: 'ALLOW' | 'HOLD';
  reasons: Array<{ code: string; outcome: string; message: string; detail?: string; passage?: string }>;
  toxicity: number;
  language: string | null;
  links: ServiceLink[];
  model: { name: string; revision: string };
  ms: number;
};
export type ModerationResult = FilterResult & { toxicity?: number; language?: string | null; model?: string };

type Fetch = typeof fetch;
type SettingsStore = { adminSetting: { findUnique(args: any): Promise<{ value: string } | null> } };

export function moderationUrl(): string | null {
  const url = process.env.MODERATION_URL?.trim();
  return url ? url.replace(/\/$/, '') : null;
}

export function parseThreshold(value: string | null | undefined): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= THRESHOLD_RANGE.min && number <= THRESHOLD_RANGE.max ? number : DEFAULT_HOLD_THRESHOLD;
}

export async function holdThreshold(prisma: SettingsStore): Promise<number> {
  const row = await prisma.adminSetting.findUnique({ where: { key: MODERATION_THRESHOLD_KEY } });
  return parseThreshold(row?.value);
}

// Outside links: not our own domains, at most 5 (the service follows them).
export function outsideLinks(text: string, ctx: FilterContext): string[] {
  const own = (ctx.ownDomains ?? ['mymusic.coach']).map((domain) => domain.toLowerCase());
  return extractLinks(text)
    .filter((link) => link.host && (link.protocol === 'https:' || link.protocol === 'http:') && !own.some((domain) => link.host === domain || link.host!.endsWith(`.${domain}`)))
    .map((link) => (/^[a-z][a-z0-9+.-]*:/i.test(link.raw) ? link.raw : `https://${link.raw}`))
    .slice(0, MAX_LINKS);
}

// Link rules on where a link ends up after its redirects. Only what the
// final address adds: a blocked or held destination. (An unencrypted final
// page is not held against the writer.)
export function redirectReasons(links: ServiceLink[], ctx: FilterContext): FilterReason[] {
  const reasons: FilterReason[] = [];
  for (const link of links) {
    if (link.error === 'PRIVATE_ADDRESS') {
      reasons.push({ code: 'LINK_REDIRECT', outcome: 'HOLD', message: 'A link leads to an address that cannot be checked - an admin looks at it first.', detail: link.url });
      continue;
    }
    if (!link.hops.length) continue;
    let from: string;
    let to: URL;
    try {
      from = new URL(link.url).hostname.toLowerCase();
      to = new URL(link.finalUrl);
    } catch {
      continue;
    }
    const host = to.hostname.toLowerCase();
    if (host === from) continue;
    const final = checkLinks([{ raw: link.finalUrl, host, protocol: 'https:', path: to.pathname }], ctx)
      .filter((reason) => reason.code !== 'LINK_UNKNOWN' && reason.code !== 'LINK_NEW_ACCOUNT' && reason.code !== 'LINK_MANY');
    for (const reason of final) {
      reasons.push({
        code: 'LINK_REDIRECT',
        outcome: reason.outcome,
        message: `A link forwards to another website. ${reason.message}`,
        detail: `${from} → ${host}`,
      });
    }
  }
  return reasons;
}

export async function callModerationService(
  url: string,
  body: { text: string; links: string[]; holdThreshold: number },
  fetchImpl: Fetch = fetch,
  timeoutMs = TIMEOUT_MS,
): Promise<ServiceAnswer> {
  const response = await fetchImpl(`${url}/v1/check`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`moderation service answered ${response.status}`);
  return (await response.json()) as ServiceAnswer;
}

function worst(reasons: FilterReason[]): FilterOutcome {
  return reasons.reduce<FilterOutcome>((current, reason) => (RANK[reason.outcome] > RANK[current] ? reason.outcome : current), 'ALLOW');
}

export async function moderate(
  prisma: SettingsStore,
  text: string,
  ctx: FilterContext,
  options: { fetchImpl?: Fetch; url?: string | null; log?: (message: string) => void } = {},
): Promise<ModerationResult> {
  const first = runContentFilter(text, ctx);
  const url = options.url === undefined ? moderationUrl() : options.url;
  if (first.outcome === 'BLOCK' || !url || !text.trim()) return first;

  const links = outsideLinks(text, ctx);
  try {
    const answer = await callModerationService(url, { text, links, holdThreshold: await holdThreshold(prisma) }, options.fetchImpl);
    const modelReasons: FilterReason[] = answer.reasons
      .filter((reason) => reason.outcome === 'HOLD')
      .map((reason) => ({ code: reason.code, outcome: 'HOLD' as const, message: reason.message, detail: reason.passage ? `${reason.detail ?? ''}: "${reason.passage.slice(0, 160)}"` : reason.detail }));
    const reasons = [...first.reasons, ...modelReasons, ...redirectReasons(answer.links ?? [], ctx)];
    return { outcome: worst(reasons), stage: 'REGEX+MODEL', reasons, toxicity: answer.toxicity, language: answer.language, model: `${answer.model.name}@${answer.model.revision.slice(0, 7)}` };
  } catch (error) {
    (options.log ?? ((message) => console.warn(message)))(`[moderation] stage 2 unavailable: ${(error as Error).message}`);
    const reasons = links.length ? [...first.reasons, UNAVAILABLE_REASON] : first.reasons;
    return { outcome: worst(reasons), stage: 'REGEX (stage 2 unavailable)', reasons };
  }
}

export async function moderationStatus(prisma: SettingsStore, fetchImpl: Fetch = fetch) {
  const url = moderationUrl();
  const threshold = await holdThreshold(prisma);
  if (!url) return { enabled: false, ready: false, model: null, revision: null, holdThreshold: threshold, error: null };
  try {
    const response = await fetchImpl(`${url}/readyz`, { signal: AbortSignal.timeout(3_000) });
    const body: any = await response.json().catch(() => ({}));
    return { enabled: true, ready: response.ok && body.ready === true, model: body.model ?? null, revision: body.revision ?? null, holdThreshold: threshold, error: response.ok ? null : `answered ${response.status}` };
  } catch (error) {
    return { enabled: true, ready: false, model: null, revision: null, holdThreshold: threshold, error: (error as Error).message };
  }
}

// For admins: the latest automatic check on each post or comment, one line
// per finding ("REGEX+MODEL · MODEL_TOXIC · toxicity 0.93 (threshold 0.80, de)").
export async function latestCheckDetails(prisma: any, targetType: 'BLOG_POST' | 'BLOG_COMMENT', ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!ids.length) return out;
  const rows = await prisma.moderationDecision.findMany({
    where: { targetType, targetId: { in: ids }, outcome: { in: ['ALLOW', 'HOLD', 'BLOCK'] } },
    orderBy: { createdAt: 'desc' },
    select: { targetId: true, stage: true, reasons: true },
  });
  for (const row of rows) {
    if (out.has(row.targetId)) continue;
    const reasons = Array.isArray(row.reasons) ? (row.reasons as FilterReason[]) : [];
    out.set(row.targetId, reasons.length ? reasons.map((r) => [row.stage, r.code, r.detail].filter(Boolean).join(' · ')) : [`${row.stage} · nothing found`]);
  }
  return out;
}
