import { GraphQLError } from 'graphql';
import { requireRole } from '../middleware/auth.js';
import { auditAdminChange } from '../lib/adminAudit.js';
import {
  BLOG_CATEGORIES, BLOG_LIMITS, blogCategoryLabel, blogPostUrl, blogShortUrl, excerpt, readingMinutes, slugify, uniqueSlug, validateBlogDraft,
} from '../lib/blog.js';
import { filterMessages, type AdminRule, type FilterResult } from '../lib/contentFilter.js';
import { latestCheckDetails, moderate } from '../lib/moderation.js';
import { isOwnedUploadUrl, storageConfigured } from '../lib/storage.js';
import { libraryShareUrl } from '../lib/libraryLinks.js';
import { BLOG_MAIL_USER_SELECT, queueRemovalMail } from '../lib/blogMail.js';
import type { GraphQLContext } from '../types.js';

// Blog (docs/plans/blog.md): posts and articles by teachers and admins.
// Authors publish directly - the content filter (lib/contentFilter.ts)
// checks every publish and every change to a live post: ALLOW publishes,
// HOLD keeps it off the site until an admin releases it (or the author
// fixes it), BLOCK refuses it with the reason. Admins can remove any post.
// Every filter and admin decision is in ModerationDecision (append-only),
// every saved version in BlogRevision (append-only), and admin actions in
// the admin change log.

type Prisma = GraphQLContext['prisma'];
type Viewer = { id: string; role: string } | null;

export const appUrl = () => (process.env.FRONTEND_URL ?? 'https://mymusic.coach').replace(/\/$/, '');
export const ownDomains = () => {
  const host = (() => {
    try {
      return new URL(appUrl()).hostname;
    } catch {
      return 'mymusic.coach';
    }
  })();
  return [...new Set([host, 'mymusic.coach'])];
};

export const AUTHOR_SELECT = {
  id: true,
  role: true,
  status: true,
  createdAt: true,
  profile: { select: { displayName: true, avatarUrl: true } },
  teacherProfile: { select: { id: true, isPublic: true, publicImageUrl: true, instruments: true } },
} as const;

const POST_INCLUDE = {
  author: { select: AUTHOR_SELECT },
  _count: { select: { comments: { where: { status: 'VISIBLE' } } } },
} as const;

const badInput = (message: string): never => {
  throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};
const notFound = (): never => {
  throw new GraphQLError('Post not found.', { extensions: { code: 'NOT_FOUND' } });
};

const isAdmin = (viewer: Viewer) => viewer?.role === 'ADMIN';

function joinInstruments(instruments: string[]): string {
  const names = instruments.map((name) => name.trim()).filter(Boolean).slice(0, 3);
  if (!names.length) return '';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

// Public author card. Never the e-mail address: authors without a display
// name show as "MyMusic.Coach author".
export function presentAuthor(user: any) {
  const profile = user.teacherProfile;
  const teacherVisible = Boolean(profile?.isPublic && (user.role === 'TEACHER' || user.role === 'ADMIN'));
  const instruments = teacherVisible ? joinInstruments(profile.instruments ?? []) : '';
  return {
    id: user.id,
    displayName: user.profile?.displayName?.trim() || 'MyMusic.Coach author',
    imageUrl: (teacherVisible ? profile.publicImageUrl : null) ?? user.profile?.avatarUrl ?? null,
    isTeacher: user.role === 'TEACHER' || teacherVisible,
    teacherProfileId: teacherVisible ? profile.id : null,
    headline: instruments ? `${instruments.charAt(0).toUpperCase()}${instruments.slice(1).toLowerCase()} teacher` : null,
  };
}

export function presentPost(post: any, viewer: Viewer) {
  const mine = Boolean(viewer && post.authorId === viewer.id);
  const insider = mine || isAdmin(viewer);
  return {
    id: post.id,
    kind: post.kind,
    slug: post.slug,
    shortId: post.shortId,
    title: post.title,
    summary: post.summary,
    excerpt: excerpt(post.body, post.summary),
    body: post.body,
    coverImageUrl: post.coverImageUrl,
    coverImageAlt: post.coverImageAlt,
    category: post.category,
    categoryLabel: blogCategoryLabel(post.category),
    tags: post.tags ?? [],
    language: post.language,
    status: post.status,
    readingMinutes: post.readingMinutes,
    commentCount: post._count?.comments ?? 0,
    publishedAt: post.publishedAt,
    contentUpdatedAt: post.contentUpdatedAt,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
    url: blogPostUrl(appUrl(), post.slug),
    shareUrl: blogShortUrl(appUrl(), post.shortId),
    author: presentAuthor(post.author),
    isMine: mine,
    heldReasons: insider ? post.heldReasons ?? [] : [],
    removedReason: insider ? post.removedReason ?? null : null,
    checkDetails: [] as string[],
  };
}

// What anyone may see: published posts by active authors.
export const PUBLIC_WHERE = { status: 'PUBLISHED', author: { status: 'ACTIVE' } } as const;

// The blog search: every word must appear somewhere in the post (title,
// summary, text, a tag or the writer's name), in any order.
export function searchWords(search: unknown): string[] {
  if (typeof search !== 'string') return [];
  return [...new Set(search.slice(0, 100).toLowerCase().split(/\s+/).map((word) => word.replace(/^[#"'(]+|["'),.!?:;]+$/g, '')).filter(Boolean))].slice(0, 8);
}

function searchCondition(word: string) {
  const contains = { contains: word, mode: 'insensitive' };
  return {
    OR: [
      { title: contains },
      { summary: contains },
      { body: contains },
      { tags: { has: word } },
      { author: { profile: { displayName: contains } } },
    ],
  };
}

function canSee(post: any, viewer: Viewer): boolean {
  if (post.status === 'PUBLISHED' && post.author?.status === 'ACTIVE') return true;
  if (isAdmin(viewer)) return true;
  return Boolean(viewer && post.authorId === viewer.id && post.status !== 'DELETED');
}

async function loadOwnPost(prisma: Prisma, viewer: { id: string; role: string }, id: string) {
  const post = await (prisma as any).blogPost.findUnique({ where: { id }, include: POST_INCLUDE });
  if (!post || post.authorId !== viewer.id || post.status === 'DELETED') notFound();
  return post;
}

async function filterContext(prisma: Prisma, authorId: string, excludePostId?: string) {
  const [author, rules, recent] = await Promise.all([
    prisma.user.findUnique({ where: { id: authorId }, select: { createdAt: true } }),
    (prisma as any).moderationRule.findMany({ where: { enabled: true } }) as Promise<AdminRule[]>,
    (prisma as any).blogPost.findMany({
      where: { authorId, status: { in: ['PUBLISHED', 'HELD'] }, ...(excludePostId ? { id: { not: excludePostId } } : {}), updatedAt: { gt: new Date(Date.now() - 7 * 24 * 3600 * 1000) } },
      select: { body: true },
      take: 20,
    }),
  ]);
  return { authorCreatedAt: author?.createdAt ?? new Date(), ownDomains: ownDomains(), rules, recentTexts: recent.map((post: any) => post.body) };
}

function filterText(post: { title: string; summary?: string | null; body: string; coverImageAlt?: string | null }): string {
  return [post.title, post.summary, post.coverImageAlt, post.body].filter(Boolean).join('\n\n');
}

async function recordDecision(tx: any, postId: string, result: FilterResult, actorId: string) {
  await tx.moderationDecision.create({
    data: { targetType: 'BLOG_POST', targetId: postId, outcome: result.outcome, stage: result.stage, reasons: result.reasons, actorId },
  });
}

// Images must be the author's own uploads (or the site's own files) - never
// a hotlink to somewhere else.
function checkImages(draft: { coverImageUrl: string | null; body: string }, authorId: string) {
  const urls = [draft.coverImageUrl, ...[...draft.body.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)].map((match) => match[1])].filter(Boolean) as string[];
  for (const url of urls) {
    const own = storageConfigured() && isOwnedUploadUrl(url, 'BLOG_IMAGE', authorId);
    const site = url.startsWith('/') && !url.startsWith('//');
    if (!own && !site) badInput('Add images with the image button - images from other websites cannot be used.');
  }
}

async function freeSlug(prisma: Prisma, title: string, postId?: string): Promise<string> {
  const base = slugify(title);
  const taken = await (prisma as any).blogPost.findMany({
    where: { slug: { startsWith: base }, ...(postId ? { id: { not: postId } } : {}) },
    select: { slug: true },
  });
  return uniqueSlug(base, new Set(taken.map((row: any) => row.slug)));
}

function pageArgs(limit?: number | null, offset?: number | null) {
  return { take: Math.min(Math.max(Math.trunc(limit ?? 20) || 20, 1), 100), skip: Math.max(Math.trunc(offset ?? 0) || 0, 0) };
}

export const blogResolvers = {
  Query: {
    blogCategories: () => BLOG_CATEGORIES.map((category) => ({ id: category.id, label: category.label })),

    async blogPosts(_: unknown, { filter, limit, offset }: any, { prisma, user }: GraphQLContext) {
      const where: any = { ...PUBLIC_WHERE };
      if (filter?.kind) where.kind = filter.kind;
      if (filter?.category) where.category = filter.category;
      if (filter?.authorId) where.authorId = filter.authorId;
      if (filter?.tag) where.tags = { has: String(filter.tag).toLowerCase() };
      const words = searchWords(filter?.search);
      if (words.length) where.AND = words.map(searchCondition);
      const { take, skip } = pageArgs(limit, offset);
      const [rows, totalCount] = await Promise.all([
        (prisma as any).blogPost.findMany({ where, include: POST_INCLUDE, orderBy: { publishedAt: 'desc' }, take, skip }),
        (prisma as any).blogPost.count({ where }),
      ]);
      return { nodes: rows.map((post: any) => presentPost(post, user)), totalCount };
    },

    async blogPost(_: unknown, { slug }: { slug: string }, { prisma, user }: GraphQLContext) {
      const post = await (prisma as any).blogPost.findUnique({ where: { slug: String(slug) }, include: POST_INCLUDE });
      return post && canSee(post, user) ? presentPost(post, user) : null;
    },

    async blogPostByShortId(_: unknown, { shortId }: { shortId: string }, { prisma, user }: GraphQLContext) {
      const post = await (prisma as any).blogPost.findUnique({ where: { shortId: String(shortId) }, include: POST_INCLUDE });
      return post && canSee(post, user) ? presentPost(post, user) : null;
    },

    async blogAuthor(_: unknown, { id }: { id: string }, { prisma }: GraphQLContext) {
      const author = await prisma.user.findUnique({ where: { id: String(id) }, select: AUTHOR_SELECT as any });
      if (!author || (author as any).status !== 'ACTIVE') return null;
      // Only people who have written something public have an author page.
      const published = await (prisma as any).blogPost.count({ where: { authorId: author.id, status: 'PUBLISHED' } });
      return published > 0 ? presentAuthor(author) : null;
    },

    async myBlogPosts(_: unknown, __: unknown, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      const rows = await (prisma as any).blogPost.findMany({
        where: { authorId: user!.id, status: { not: 'DELETED' } },
        include: POST_INCLUDE,
        orderBy: { updatedAt: 'desc' },
        take: 200,
      });
      return rows.map((post: any) => presentPost(post, user));
    },

    async myBlogPost(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      return presentPost(await loadOwnPost(prisma, user!, id), user);
    },

    async adminBlogPosts(_: unknown, { status, limit, offset }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const where: any = status ? { status } : { status: { not: 'DELETED' } };
      const { take, skip } = pageArgs(limit, offset);
      const [rows, totalCount] = await Promise.all([
        (prisma as any).blogPost.findMany({ where, include: POST_INCLUDE, orderBy: { updatedAt: 'desc' }, take, skip }),
        (prisma as any).blogPost.count({ where }),
      ]);
      const details = await latestCheckDetails(prisma, 'BLOG_POST', rows.map((post: any) => post.id));
      return { nodes: rows.map((post: any) => ({ ...presentPost(post, user), checkDetails: details.get(post.id) ?? [] })), totalCount };
    },

    // Public pages for sitemap.xml (apps/web/src/app/sitemap.ts).
    async sitemapEntries(_: unknown, __: unknown, { prisma }: GraphQLContext) {
      const [courses, teachers, posts, items] = await Promise.all([
        prisma.course.findMany({ where: { status: 'PUBLISHED' }, select: { slug: true, updatedAt: true }, take: 5000 }),
        prisma.teacherProfile.findMany({
          where: { isPublic: true, user: { status: 'ACTIVE', role: { in: ['TEACHER', 'ADMIN'] } } } as any,
          select: { id: true, updatedAt: true } as any,
          take: 5000,
        }),
        (prisma as any).blogPost.findMany({ where: PUBLIC_WHERE, select: { slug: true, publishedAt: true, contentUpdatedAt: true }, take: 5000 }),
        prisma.libraryItem.findMany({ where: { hiddenAt: null, visibility: 'PUBLIC' } as any, select: { shortId: true }, orderBy: { id: 'asc' }, take: 40000 }),
      ]);
      const origin = appUrl();
      return [
        ...courses.map((course: any) => ({ path: `/courses/${course.slug}`, lastModified: course.updatedAt })),
        ...teachers.map((teacher: any) => ({ path: `/teachers/${teacher.id}`, lastModified: teacher.updatedAt ?? null })),
        ...posts.map((post: any) => ({ path: `/blog/${post.slug}`, lastModified: post.contentUpdatedAt ?? post.publishedAt })),
        // The Library's canonical links are its /l/<shortId> share links.
        ...items.map((item: any) => ({ path: libraryShareUrl(item.shortId).slice(origin.length) || `/l/${item.shortId}`, lastModified: null })),
      ];
    },
  },

  Mutation: {
    async saveBlogPost(_: unknown, { id, input }: any, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      const viewer = user!;
      const checked = validateBlogDraft(input ?? {});
      if (!checked.ok) return badInput(checked.error);
      const draft = checked.draft;
      checkImages(draft, viewer.id);
      const minutes = readingMinutes(draft.body);
      const fields = {
        kind: draft.kind,
        title: draft.title,
        summary: draft.summary,
        body: draft.body,
        coverImageUrl: draft.coverImageUrl,
        coverImageAlt: draft.coverImageAlt,
        category: draft.category,
        tags: draft.tags,
        language: draft.language,
        readingMinutes: minutes,
      };
      const revision = (version: number) => ({
        version,
        editorId: viewer.id,
        title: draft.title,
        summary: draft.summary,
        body: draft.body,
        coverImageUrl: draft.coverImageUrl,
        category: draft.category,
        tags: draft.tags,
      });

      if (!id) {
        const slug = await freeSlug(prisma, draft.title);
        const created = await (prisma as any).blogPost.create({
          data: { ...fields, slug, authorId: viewer.id, status: 'DRAFT', version: 1, revisions: { create: [revision(1)] } },
          include: POST_INCLUDE,
        });
        return { post: presentPost(created, viewer), outcome: 'SAVED', messages: [] };
      }

      const post = await loadOwnPost(prisma, viewer, id);
      if (post.status === 'REMOVED') badInput('An admin removed this post - it cannot be changed. Write a new one instead.');
      const live = post.status === 'PUBLISHED' || post.status === 'HELD';
      // The address stays fixed once the post has been public.
      const slug = post.publishedAt ? post.slug : await freeSlug(prisma, draft.title, post.id);
      const version = post.version + 1;

      if (!live) {
        const saved = await (prisma as any).blogPost.update({
          where: { id: post.id },
          data: { ...fields, slug, version, revisions: { create: [revision(version)] } },
          include: POST_INCLUDE,
        });
        return { post: presentPost(saved, viewer), outcome: 'SAVED', messages: [] };
      }

      // A live post: the change goes through the filter before it is public.
      const result = await moderate(prisma, filterText(draft), await filterContext(prisma, viewer.id, post.id));
      const messages = filterMessages(result);
      if (result.outcome === 'BLOCK') {
        await recordDecision(prisma as any, post.id, result, viewer.id);
        return { post: presentPost(post, viewer), outcome: 'BLOCKED', messages };
      }
      const now = new Date();
      const saved = await prisma.$transaction(async (tx: any) => {
        await recordDecision(tx, post.id, result, viewer.id);
        return tx.blogPost.update({
          where: { id: post.id },
          data: {
            ...fields,
            slug,
            version,
            status: result.outcome === 'ALLOW' ? 'PUBLISHED' : 'HELD',
            heldReasons: result.outcome === 'HOLD' ? messages : [],
            contentUpdatedAt: now,
            revisions: { create: [revision(version)] },
          },
          include: POST_INCLUDE,
        });
      });
      return { post: presentPost(saved, viewer), outcome: result.outcome === 'ALLOW' ? 'PUBLISHED' : 'HELD', messages };
    },

    async publishBlogPost(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      const viewer = user!;
      const post = await loadOwnPost(prisma, viewer, id);
      if (post.status === 'REMOVED') badInput('An admin removed this post - it cannot be published again.');
      if (post.status === 'PUBLISHED') return { post: presentPost(post, viewer), outcome: 'PUBLISHED', messages: [] };
      const result = await moderate(prisma, filterText(post), await filterContext(prisma, viewer.id, post.id));
      const messages = filterMessages(result);
      if (result.outcome === 'BLOCK') {
        await recordDecision(prisma as any, post.id, result, viewer.id);
        return { post: presentPost(post, viewer), outcome: 'BLOCKED', messages };
      }
      const now = new Date();
      const saved = await prisma.$transaction(async (tx: any) => {
        await recordDecision(tx, post.id, result, viewer.id);
        return tx.blogPost.update({
          where: { id: post.id },
          data: result.outcome === 'ALLOW'
            ? { status: 'PUBLISHED', heldReasons: [], publishedAt: post.publishedAt ?? now, ...(post.publishedAt ? { contentUpdatedAt: now } : {}) }
            : { status: 'HELD', heldReasons: messages },
          include: POST_INCLUDE,
        });
      });
      return { post: presentPost(saved, viewer), outcome: result.outcome === 'ALLOW' ? 'PUBLISHED' : 'HELD', messages };
    },

    async unpublishBlogPost(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      const post = await loadOwnPost(prisma, user!, id);
      if (post.status === 'REMOVED') badInput('An admin removed this post.');
      const saved = await (prisma as any).blogPost.update({ where: { id: post.id }, data: { status: 'DRAFT', heldReasons: [] }, include: POST_INCLUDE });
      return presentPost(saved, user);
    },

    async deleteBlogPost(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'TEACHER', 'ADMIN');
      const post = await loadOwnPost(prisma, user!, id);
      await (prisma as any).blogPost.update({ where: { id: post.id }, data: { status: 'DELETED' } });
      return true;
    },

    async removeBlogPost(_: unknown, { id, reason }: { id: string; reason: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const text = String(reason ?? '').replace(/\s+/g, ' ').trim();
      if (!text) badInput('Give the reason - the author sees it.');
      if (text.length > BLOG_LIMITS.removedReason) badInput(`The reason can have up to ${BLOG_LIMITS.removedReason} characters.`);
      const post = await (prisma as any).blogPost.findUnique({ where: { id }, include: POST_INCLUDE });
      if (!post || post.status === 'DELETED') notFound();
      const now = new Date();
      const saved = await prisma.$transaction(async (tx: any) => {
        await tx.moderationDecision.create({
          data: { targetType: 'BLOG_POST', targetId: post.id, outcome: 'REMOVE', stage: 'ADMIN', reasons: [{ code: 'ADMIN', outcome: 'BLOCK', message: text }], actorId: user!.id },
        });
        const author = await tx.user.findUnique({ where: { id: post.authorId }, select: BLOG_MAIL_USER_SELECT });
        if (author && post.status !== 'DRAFT') {
          await queueRemovalMail(tx, { author, what: 'POST', postTitle: post.title, reason: text, url: `${appUrl()}/dashboard/blog` });
        }
        return tx.blogPost.update({
          where: { id: post.id },
          data: { status: 'REMOVED', removedAt: now, removedById: user!.id, removedReason: text },
          include: POST_INCLUDE,
        });
      });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'remove', target: post.slug, before: { status: post.status }, after: { status: 'REMOVED', reason: text } });
      return presentPost(saved, user);
    },

    async releaseBlogPost(_: unknown, { id }: { id: string }, { prisma, user }: GraphQLContext) {
      requireRole(user, 'ADMIN');
      const post = await (prisma as any).blogPost.findUnique({ where: { id }, include: POST_INCLUDE });
      if (!post || post.status !== 'HELD') badInput('Only a post held by the filter can be released.');
      const now = new Date();
      const saved = await prisma.$transaction(async (tx: any) => {
        await tx.moderationDecision.create({
          data: { targetType: 'BLOG_POST', targetId: post.id, outcome: 'RELEASE', stage: 'ADMIN', reasons: [], actorId: user!.id },
        });
        return tx.blogPost.update({
          where: { id: post.id },
          data: { status: 'PUBLISHED', heldReasons: [], publishedAt: post.publishedAt ?? now },
          include: POST_INCLUDE,
        });
      });
      await auditAdminChange(prisma, user!.id, { area: 'blog', action: 'release', target: post.slug, before: { status: 'HELD', reasons: post.heldReasons }, after: { status: 'PUBLISHED' } });
      return presentPost(saved, user);
    },
  },
};
