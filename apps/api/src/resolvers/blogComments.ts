import { GraphQLError } from 'graphql';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { auditAdminChange } from '../lib/adminAudit.js';
import { BLOG_LIMITS } from '../lib/blog.js';
import { BLOG_MAIL_USER_SELECT, queueCommentMails, queueRemovalMail } from '../lib/blogMail.js';
import { compileAdminPattern, filterMessages, type AdminRule, type FilterResult } from '../lib/contentFilter.js';
import { DEFAULT_HOLD_THRESHOLD, MODERATION_THRESHOLD_KEY, THRESHOLD_RANGE, latestCheckDetails, moderate, moderationStatus } from '../lib/moderation.js';
import { AUTHOR_SELECT, PUBLIC_WHERE, appUrl, ownDomains, presentAuthor } from './blog.js';
import type { GraphQLContext } from '../types.js';

// Blog comments (docs/plans/blog.md, slice 2). Every signed-in user can
// comment on a published post and reply to a top-level comment. Each
// comment passes the content filter first: ALLOW shows it, HOLD keeps it
// for an admin (the writer sees it with the reason), BLOCK refuses it.
// Three open reports hide a comment until an admin decides. Admins remove
// or release comments, dismiss reports, edit the filter's extra rules and
// block people from commenting. Decisions go to ModerationDecision
// (targetType BLOG_COMMENT) and the admin change log (area "blog").

type Prisma = GraphQLContext['prisma'];
type Viewer = { id: string; role: string } | null;

export const COMMENT_LIMITS = { body: 2_000, perMinute: 5, reportsToHide: 3, rulePattern: 200, banReason: 500 } as const;
export const REPORT_REASONS = ['HATE', 'HARASSMENT', 'SPAM', 'OFF_TOPIC', 'OTHER'] as const;
export const REPORTED_HOLD_MESSAGE = 'Several readers reported this comment - an admin checks it.';

const COMMENT_INCLUDE = { author: { select: AUTHOR_SELECT } } as const;
const ADMIN_INCLUDE = {
  author: { select: AUTHOR_SELECT },
  post: { select: { id: true, title: true, slug: true } },
  reports: { where: { resolvedAt: null }, select: { reason: true, createdAt: true }, orderBy: { createdAt: 'asc' as const } },
} as const;

const badInput = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};
const forbidden = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'FORBIDDEN' } });
};
const notFound = (): never => {
  throw new GraphQLError('Comment not found.', { extensions: { code: 'NOT_FOUND' } });
};

const isAdmin = (viewer: Viewer) => viewer?.role === 'ADMIN';
const db = (prisma: Prisma) => prisma as any;

// Trims, normalises line breaks and keeps at most two empty lines in a row.
export function cleanCommentBody(value: unknown): string {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function validateCommentBody(value: unknown): string {
  const body = cleanCommentBody(value);
  if (!body) badInput('Write something first.');
  if (body.length > COMMENT_LIMITS.body) badInput(`A comment can have up to ${COMMENT_LIMITS.body.toLocaleString('en')} characters.`);
  return body;
}

export function commentUrl(slug: string, commentId: string): string {
  return `${appUrl()}/blog/${slug}#comment-${commentId}`;
}

const PLACEHOLDER_AUTHOR = { id: '', displayName: '', imageUrl: null, isTeacher: false, teacherProfileId: null, headline: null };

export function presentComment(comment: any, viewer: Viewer, postAuthorId: string | null, extra: { replies?: any[]; reportedIds?: Set<string>; admin?: boolean } = {}) {
  const mine = Boolean(viewer && comment.authorId === viewer.id);
  const insider = mine || isAdmin(viewer);
  const gone = comment.status === 'REMOVED' || comment.status === 'DELETED';
  return {
    id: comment.id,
    postId: comment.postId,
    parentId: comment.parentId,
    body: gone && !insider ? '' : comment.body,
    status: comment.status,
    author: gone && !insider ? PLACEHOLDER_AUTHOR : presentAuthor(comment.author),
    createdAt: comment.createdAt,
    editedAt: comment.editedAt,
    isMine: mine,
    byPostAuthor: Boolean(postAuthorId && comment.authorId === postAuthorId),
    reportedByMe: Boolean(extra.reportedIds?.has(comment.id)),
    heldReasons: insider ? (comment.heldReasons as string[]) ?? [] : [],
    removedReason: insider ? comment.removedReason ?? null : null,
    replies: extra.replies ?? [],
    post: extra.admin && comment.post ? comment.post : null,
    reportCount: extra.admin ? comment.reportCount : null,
    reports: extra.admin ? comment.reports ?? [] : [],
    checkDetails: [] as string[],
  };
}

// Builds the thread a viewer sees: visible comments, the viewer's own held
// ones, and removed or deleted top-level comments only as a placeholder
// when visible replies hang under them.
export function buildThread(rows: any[], viewer: Viewer, postAuthorId: string, reportedIds: Set<string>) {
  const shown = (comment: any) => comment.status === 'VISIBLE' || (comment.status === 'HELD' && viewer && comment.authorId === viewer.id);
  const repliesByParent = new Map<string, any[]>();
  for (const row of rows) {
    if (!row.parentId || !shown(row)) continue;
    const list = repliesByParent.get(row.parentId) ?? [];
    list.push(presentComment(row, viewer, postAuthorId, { reportedIds }));
    repliesByParent.set(row.parentId, list);
  }
  const thread: any[] = [];
  for (const row of rows) {
    if (row.parentId) continue;
    const replies = repliesByParent.get(row.id) ?? [];
    if (shown(row) || ((row.status === 'REMOVED' || row.status === 'DELETED') && replies.length > 0)) {
      thread.push(presentComment(row, viewer, postAuthorId, { replies, reportedIds }));
    }
  }
  return thread;
}

async function commentFilterContext(prisma: Prisma, authorId: string, excludeCommentId?: string) {
  const [author, rules, recent] = await Promise.all([
    prisma.user.findUnique({ where: { id: authorId }, select: { createdAt: true } }),
    db(prisma).moderationRule.findMany({ where: { enabled: true } }) as Promise<AdminRule[]>,
    db(prisma).blogComment.findMany({
      where: {
        authorId,
        status: { in: ['VISIBLE', 'HELD'] },
        ...(excludeCommentId ? { id: { not: excludeCommentId } } : {}),
        createdAt: { gt: new Date(Date.now() - 7 * 24 * 3600 * 1000) },
      },
      select: { body: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
  ]);
  return { authorCreatedAt: author?.createdAt ?? new Date(), ownDomains: ownDomains(), rules, recentTexts: recent.map((row: any) => row.body) };
}

async function recordDecision(tx: any, commentId: string, result: Pick<FilterResult, 'outcome' | 'reasons'> & { stage: string }, actorId: string | null) {
  await tx.moderationDecision.create({
    data: { targetType: 'BLOG_COMMENT', targetId: commentId, outcome: result.outcome, stage: result.stage, reasons: result.reasons, actorId },
  });
}

async function commentAccess(prisma: Prisma, viewer: Viewer): Promise<{ canComment: boolean; reason: string | null }> {
  if (!viewer) return { canComment: false, reason: 'SIGN_IN' };
  const [account, ban] = await Promise.all([
    prisma.user.findUnique({ where: { id: viewer.id }, select: { status: true } }),
    db(prisma).blogCommentBan.findUnique({ where: { userId: viewer.id } }),
  ]);
  if (!account || account.status !== 'ACTIVE' || ban) return { canComment: false, reason: 'BLOCKED' };
  return { canComment: true, reason: null };
}

async function requireCommenter(prisma: Prisma, viewer: Viewer) {
  requireAuth(viewer as any);
  const access = await commentAccess(prisma, viewer);
  if (!access.canComment) forbidden('You cannot comment on the blog. If you think this is a mistake, write to Support.');
}

async function loadPublicPost(prisma: Prisma, postId: string) {
  const post = await db(prisma).blogPost.findFirst({ where: { id: String(postId), ...PUBLIC_WHERE }, select: { id: true, slug: true, title: true, authorId: true } });
  if (!post) throw new GraphQLError('Post not found.', { extensions: { code: 'NOT_FOUND' } });
  return post;
}

// E-mails the post author (and the person replied to) the first time a
// comment is visible. Runs inside the transaction that made it visible.
async function notifyIfFirstVisible(tx: any, comment: any, post: { title: string; slug: string; authorId: string }) {
  if (comment.status !== 'VISIBLE' || comment.notifiedAt) return;
  const [commenter, postAuthor, parent] = await Promise.all([
    tx.user.findUnique({ where: { id: comment.authorId }, select: BLOG_MAIL_USER_SELECT }),
    tx.user.findUnique({ where: { id: post.authorId }, select: BLOG_MAIL_USER_SELECT }),
    comment.parentId ? tx.blogComment.findUnique({ where: { id: comment.parentId }, select: { status: true, author: { select: BLOG_MAIL_USER_SELECT } } }) : null,
  ]);
  if (commenter && postAuthor) {
    await queueCommentMails(tx, {
      commenter,
      postAuthor,
      parentAuthor: parent && parent.status === 'VISIBLE' ? parent.author : null,
      postTitle: post.title,
      commentUrl: commentUrl(post.slug, comment.id),
      body: comment.body,
    });
  }
  await tx.blogComment.update({ where: { id: comment.id }, data: { notifiedAt: new Date() } });
}

function outcomeResult(result: FilterResult) {
  return result.outcome === 'BLOCK' ? 'BLOCKED' : result.outcome === 'HOLD' ? 'HELD' : 'VISIBLE';
}

async function loadAdminComment(prisma: Prisma, id: string) {
  const comment = await db(prisma).blogComment.findUnique({ where: { id: String(id) }, include: ADMIN_INCLUDE });
  if (!comment) notFound();
  return comment;
}

const RULE_CATEGORY = /^[A-Z][A-Z_]{1,29}$/;
const DOMAIN_PATTERN = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function validateRuleInput(input: any) {
  const kind = String(input?.kind ?? '');
  const action = String(input?.action ?? '');
  if (kind !== 'TEXT' && kind !== 'DOMAIN') badInput('Choose a word rule or a domain rule.');
  if (!['HOLD', 'BLOCK', 'ALLOW'].includes(action)) badInput('Choose hold, block or allow.');
  if (action === 'ALLOW' && kind !== 'DOMAIN') badInput('Only domains can be allowed - words can be held or blocked.');
  let pattern = String(input?.pattern ?? '').trim();
  if (!pattern) badInput('Enter the word, phrase or domain.');
  if (pattern.length > COMMENT_LIMITS.rulePattern) badInput(`A rule can have up to ${COMMENT_LIMITS.rulePattern} characters.`);
  if (kind === 'DOMAIN') {
    pattern = pattern.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
    if (!DOMAIN_PATTERN.test(pattern)) badInput('Enter a domain like example.com.');
  } else if (!compileAdminPattern(pattern)) {
    badInput('This is not a valid pattern. Use plain words, or check the regular expression.');
  }
  const category = String(input?.category ?? 'CUSTOM').trim().toUpperCase().replace(/[\s-]+/g, '_') || 'CUSTOM';
  if (!RULE_CATEGORY.test(category)) badInput('Use a short category like SPAM or INSULT.');
  const note = input?.note == null ? null : String(input.note).trim().slice(0, 300) || null;
  return { kind, action, pattern, category, note, enabled: input?.enabled ?? true };
}

export const blogCommentResolvers = {
  Query: {
    async blogComments(_: unknown, { postId }: { postId: string }, { prisma, user }: GraphQLContext) {
      const post = await db(prisma).blogPost.findFirst({ where: { id: String(postId), ...PUBLIC_WHERE }, select: { id: true, authorId: true } });
      if (!post) return [];
      const [rows, reports] = await Promise.all([
        db(prisma).blogComment.findMany({ where: { postId: post.id }, include: COMMENT_INCLUDE, orderBy: { createdAt: 'asc' }, take: 1000 }),
        user ? db(prisma).blogCommentReport.findMany({ where: { reporterId: user.id, comment: { postId: post.id } }, select: { commentId: true } }) : [],
      ]);
      return buildThread(rows, user, post.authorId, new Set(reports.map((report: any) => report.commentId)));
    },

    blogCommentAccess: (_: unknown, __: unknown, { prisma, user }: GraphQLContext) => commentAccess(prisma, user),

    async adminBlogComments(_: unknown, { status, limit, offset }: { status?: string | null; limit?: number | null; offset?: number | null }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const where: any =
        status === 'REPORTED' ? { status: 'VISIBLE', reports: { some: { resolvedAt: null } } }
          : status && ['VISIBLE', 'HELD', 'REMOVED', 'DELETED'].includes(status) ? { status }
            : { status: { not: 'DELETED' } };
      const take = Math.min(Math.max(limit ?? 25, 1), 100);
      const skip = Math.max(offset ?? 0, 0);
      const [rows, totalCount] = await Promise.all([
        db(prisma).blogComment.findMany({ where, include: ADMIN_INCLUDE, orderBy: { updatedAt: 'desc' }, take, skip }),
        db(prisma).blogComment.count({ where }),
      ]);
      const details = await latestCheckDetails(prisma, 'BLOG_COMMENT', rows.map((row: any) => row.id));
      return { nodes: rows.map((row: any) => ({ ...presentComment(row, user, null, { admin: true }), checkDetails: details.get(row.id) ?? [] })), totalCount };
    },

    async adminModerationStatus(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return moderationStatus(prisma as any);
    },

    async adminModerationRules(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      return db(prisma).moderationRule.findMany({ orderBy: [{ kind: 'asc' }, { createdAt: 'desc' }] });
    },

    async adminBlogCommentBans(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const bans = await db(prisma).blogCommentBan.findMany({ include: { user: { select: AUTHOR_SELECT } }, orderBy: { createdAt: 'desc' } });
      return bans.map((ban: any) => ({ user: presentAuthor(ban.user), reason: ban.reason, createdAt: ban.createdAt }));
    },
  },

  Mutation: {
    async addBlogComment(_: unknown, { postId, parentId, body }: { postId: string; parentId?: string | null; body: string }, { prisma, user }: GraphQLContext) {
      await requireCommenter(prisma, user);
      const post = await loadPublicPost(prisma, postId);
      const text = validateCommentBody(body);
      let parent: any = null;
      if (parentId) {
        parent = await db(prisma).blogComment.findUnique({ where: { id: String(parentId) }, select: { id: true, postId: true, parentId: true, status: true } });
        if (!parent || parent.postId !== post.id || parent.status !== 'VISIBLE') badInput('This comment cannot be replied to any more.');
        // One level deep: a reply to a reply joins the same thread.
        if (parent.parentId) parent = { ...parent, id: parent.parentId };
      }
      const recent = await db(prisma).blogComment.count({ where: { authorId: user!.id, createdAt: { gt: new Date(Date.now() - 60_000) } } });
      if (recent >= COMMENT_LIMITS.perMinute) badInput('You are commenting very fast. Wait a minute, then try again.');

      const result = await moderate(prisma, text, await commentFilterContext(prisma, user!.id));
      const messages = filterMessages(result);
      if (result.outcome === 'BLOCK') {
        await db(prisma).moderationDecision.create({
          data: { targetType: 'BLOG_COMMENT', targetId: `refused:${post.id}`, outcome: 'BLOCK', stage: result.stage, reasons: result.reasons, actorId: user!.id },
        });
        return { outcome: 'BLOCKED', messages, comment: null };
      }
      const saved = await prisma.$transaction(async (tx: any) => {
        const comment = await tx.blogComment.create({
          data: {
            postId: post.id,
            authorId: user!.id,
            parentId: parent?.id ?? null,
            body: text,
            status: result.outcome === 'HOLD' ? 'HELD' : 'VISIBLE',
            heldReasons: result.outcome === 'HOLD' ? messages : [],
          },
          include: COMMENT_INCLUDE,
        });
        await recordDecision(tx, comment.id, result, user!.id);
        await notifyIfFirstVisible(tx, comment, post);
        return comment;
      });
      return { outcome: outcomeResult(result), messages, comment: presentComment(saved, user, post.authorId) };
    },

    async editBlogComment(_: unknown, { id, body }: { id: string; body: string }, { prisma, user }: GraphQLContext) {
      await requireCommenter(prisma, user);
      const comment = await db(prisma).blogComment.findUnique({ where: { id: String(id) }, include: { post: { select: { id: true, slug: true, title: true, authorId: true, status: true } } } });
      if (!comment || comment.authorId !== user!.id || (comment.status !== 'VISIBLE' && comment.status !== 'HELD')) notFound();
      if (comment.post.status !== 'PUBLISHED') badInput('Comments on this post cannot be changed any more.');
      const text = validateCommentBody(body);
      if (text === comment.body) {
        const unchanged = await db(prisma).blogComment.findUnique({ where: { id: comment.id }, include: COMMENT_INCLUDE });
        return { outcome: comment.status, messages: (comment.heldReasons as string[]) ?? [], comment: presentComment(unchanged, user, comment.post.authorId) };
      }

      const result = await moderate(prisma, text, await commentFilterContext(prisma, user!.id, comment.id));
      const messages = filterMessages(result);
      if (result.outcome === 'BLOCK') {
        await recordDecision(db(prisma), comment.id, result, user!.id);
        return { outcome: 'BLOCKED', messages, comment: null };
      }
      // Reports stay: a reported comment hidden by readers stays hidden
      // until an admin decides, whatever the edit.
      const heldByReports = comment.reportCount >= COMMENT_LIMITS.reportsToHide;
      const held = result.outcome === 'HOLD' || heldByReports;
      const heldReasons = [...(result.outcome === 'HOLD' ? messages : []), ...(heldByReports ? [REPORTED_HOLD_MESSAGE] : [])];
      const saved = await prisma.$transaction(async (tx: any) => {
        const updated = await tx.blogComment.update({
          where: { id: comment.id },
          data: { body: text, editedAt: new Date(), status: held ? 'HELD' : 'VISIBLE', heldReasons },
          include: COMMENT_INCLUDE,
        });
        await recordDecision(tx, comment.id, result, user!.id);
        await notifyIfFirstVisible(tx, updated, comment.post);
        return updated;
      });
      return { outcome: held ? 'HELD' : 'VISIBLE', messages: heldReasons, comment: presentComment(saved, user, comment.post.authorId) };
    },

    async deleteBlogComment(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      const comment = await db(prisma).blogComment.findUnique({ where: { id: String(id) }, select: { id: true, authorId: true, status: true } });
      if (!comment || comment.authorId !== user.id || comment.status === 'DELETED') notFound();
      if (comment.status === 'REMOVED') return true;
      await db(prisma).blogComment.update({ where: { id: comment.id }, data: { status: 'DELETED' } });
      return true;
    },

    async reportBlogComment(_: unknown, { id, reason }: { id: string; reason: string }, { prisma, user }: GraphQLContext) {
      requireAuth(user);
      if (!REPORT_REASONS.includes(reason as any)) badInput('Choose a reason.');
      const comment = await db(prisma).blogComment.findUnique({ where: { id: String(id) }, select: { id: true, authorId: true, status: true, post: { select: { status: true } } } });
      if (!comment || comment.status !== 'VISIBLE' || comment.post.status !== 'PUBLISHED') notFound();
      if (comment.authorId === user.id) badInput('You cannot report your own comment - edit or delete it instead.');
      await prisma.$transaction(async (tx: any) => {
        const existing = await tx.blogCommentReport.findUnique({ where: { commentId_reporterId: { commentId: comment.id, reporterId: user.id } } });
        if (existing) return;
        await tx.blogCommentReport.create({ data: { commentId: comment.id, reporterId: user.id, reason } });
        const open = await tx.blogCommentReport.count({ where: { commentId: comment.id, resolvedAt: null } });
        const hide = open >= COMMENT_LIMITS.reportsToHide;
        await tx.blogComment.update({
          where: { id: comment.id },
          data: { reportCount: open, ...(hide ? { status: 'HELD', heldReasons: [REPORTED_HOLD_MESSAGE] } : {}) },
        });
        if (hide) await recordDecision(tx, comment.id, { outcome: 'HOLD', stage: 'REPORTS', reasons: [{ code: 'REPORTED', outcome: 'HOLD', message: REPORTED_HOLD_MESSAGE, detail: String(open) }] }, null);
      });
      return true;
    },

    async removeBlogComment(_: unknown, { id, reason }: { id: string; reason: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const text = String(reason ?? '').replace(/\s+/g, ' ').trim();
      if (!text) badInput('Give the reason - the writer sees it.');
      if (text.length > BLOG_LIMITS.removedReason) badInput(`The reason can have up to ${BLOG_LIMITS.removedReason} characters.`);
      const comment = await loadAdminComment(prisma, id);
      if (comment.status === 'DELETED' || comment.status === 'REMOVED') badInput('This comment is already gone.');
      const now = new Date();
      await prisma.$transaction(async (tx: any) => {
        await tx.moderationDecision.create({
          data: { targetType: 'BLOG_COMMENT', targetId: comment.id, outcome: 'REMOVE', stage: 'ADMIN', reasons: [{ code: 'ADMIN', outcome: 'BLOCK', message: text }], actorId: user!.id },
        });
        await tx.blogCommentReport.updateMany({ where: { commentId: comment.id, resolvedAt: null }, data: { resolvedAt: now, resolvedById: user!.id } });
        await tx.blogComment.update({ where: { id: comment.id }, data: { status: 'REMOVED', removedAt: now, removedById: user!.id, removedReason: text } });
        const author = await tx.user.findUnique({ where: { id: comment.authorId }, select: BLOG_MAIL_USER_SELECT });
        if (author) await queueRemovalMail(tx, { author, what: 'COMMENT', postTitle: comment.post.title, reason: text, url: `${appUrl()}/blog/${comment.post.slug}`, body: comment.body });
      });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'remove-comment', target: `${comment.post.slug}#${comment.id}`, before: { status: comment.status }, after: { status: 'REMOVED', reason: text } });
      return presentComment(await loadAdminComment(prisma, comment.id), user, null, { admin: true });
    },

    async releaseBlogComment(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const comment = await loadAdminComment(prisma, id);
      if (comment.status !== 'HELD') badInput('Only a held comment can be released.');
      const post = await db(prisma).blogPost.findUnique({ where: { id: comment.postId }, select: { title: true, slug: true, authorId: true } });
      const now = new Date();
      await prisma.$transaction(async (tx: any) => {
        await recordDecision(tx, comment.id, { outcome: 'RELEASE', stage: 'ADMIN', reasons: [] } as any, user!.id);
        await tx.blogCommentReport.updateMany({ where: { commentId: comment.id, resolvedAt: null }, data: { resolvedAt: now, resolvedById: user!.id } });
        const updated = await tx.blogComment.update({ where: { id: comment.id }, data: { status: 'VISIBLE', heldReasons: [], reportCount: 0 } });
        await notifyIfFirstVisible(tx, updated, post);
      });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'release-comment', target: `${comment.post.slug}#${comment.id}`, before: { status: 'HELD', reasons: comment.heldReasons }, after: { status: 'VISIBLE' } });
      return presentComment(await loadAdminComment(prisma, comment.id), user, null, { admin: true });
    },

    async dismissBlogCommentReports(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const comment = await loadAdminComment(prisma, id);
      if (comment.status !== 'VISIBLE') badInput('Release a held comment instead.');
      await prisma.$transaction(async (tx: any) => {
        await tx.blogCommentReport.updateMany({ where: { commentId: comment.id, resolvedAt: null }, data: { resolvedAt: new Date(), resolvedById: user!.id } });
        await tx.blogComment.update({ where: { id: comment.id }, data: { reportCount: 0 } });
      });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'dismiss-reports', target: `${comment.post.slug}#${comment.id}`, before: { reports: comment.reportCount }, after: { reports: 0 } });
      return presentComment(await loadAdminComment(prisma, comment.id), user, null, { admin: true });
    },

    async setModerationHoldThreshold(_: unknown, { value }: { value: number }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const number = Math.round(Number(value) * 100) / 100;
      if (!Number.isFinite(number) || number < THRESHOLD_RANGE.min || number > THRESHOLD_RANGE.max) {
        badInput(`Choose a value between ${THRESHOLD_RANGE.min} and ${THRESHOLD_RANGE.max}.`);
      }
      const before = await prisma.adminSetting.findUnique({ where: { key: MODERATION_THRESHOLD_KEY } });
      await prisma.adminSetting.upsert({ where: { key: MODERATION_THRESHOLD_KEY }, create: { key: MODERATION_THRESHOLD_KEY, value: String(number) }, update: { value: String(number) } });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'set-hold-threshold', target: MODERATION_THRESHOLD_KEY, before: { value: before?.value ?? String(DEFAULT_HOLD_THRESHOLD) }, after: { value: String(number) } });
      return moderationStatus(prisma as any);
    },

    async saveModerationRule(_: unknown, { id, input }: { id?: string | null; input: any }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const data = validateRuleInput(input);
      if (id) {
        const before = await db(prisma).moderationRule.findUnique({ where: { id } });
        if (!before) throw new GraphQLError('Rule not found.', { extensions: { code: 'NOT_FOUND' } });
        const saved = await db(prisma).moderationRule.update({ where: { id }, data });
        await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'update-rule', target: saved.id, before, after: saved });
        return saved;
      }
      const saved = await db(prisma).moderationRule.create({ data: { ...data, createdById: user!.id } });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'add-rule', target: saved.id, before: null, after: saved });
      return saved;
    },

    async deleteModerationRule(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const before = await db(prisma).moderationRule.findUnique({ where: { id } });
      if (!before) return false;
      await db(prisma).moderationRule.delete({ where: { id } });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'delete-rule', target: id, before, after: null });
      return true;
    },

    async blockBlogCommenter(_: unknown, { userId, reason }: { userId: string; reason: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const text = String(reason ?? '').replace(/\s+/g, ' ').trim();
      if (!text) badInput('Give the reason.');
      if (text.length > COMMENT_LIMITS.banReason) badInput(`The reason can have up to ${COMMENT_LIMITS.banReason} characters.`);
      const target = await prisma.user.findUnique({ where: { id: String(userId) }, select: { id: true, role: true } });
      if (!target) throw new GraphQLError('User not found.', { extensions: { code: 'NOT_FOUND' } });
      if (target.role === 'ADMIN' || target.id === user!.id) badInput('Admins cannot be blocked from commenting.');
      await db(prisma).blogCommentBan.upsert({ where: { userId: target.id }, create: { userId: target.id, reason: text, createdById: user!.id }, update: { reason: text } });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'block-commenter', target: target.id, before: null, after: { reason: text } });
      return true;
    },

    async unblockBlogCommenter(_: unknown, { userId }: { userId: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const ban = await db(prisma).blogCommentBan.findUnique({ where: { userId: String(userId) } });
      if (!ban) return false;
      await db(prisma).blogCommentBan.delete({ where: { userId: ban.userId } });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'unblock-commenter', target: ban.userId, before: { reason: ban.reason }, after: null });
      return true;
    },
  },
};
