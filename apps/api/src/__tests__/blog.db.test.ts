// Blog slice 1 end to end against a real PostgreSQL with every migration
// applied (docs/plans/blog.md): teachers and admins publish directly, the
// content filter allows, holds or blocks, admins release and remove, every
// version and decision is kept. Runs only with TEST_DATABASE_URL set, e.g.
//   TEST_DATABASE_URL=postgresql://... npx jest blog.db

import { PrismaClient } from '@my-music-coach/database';
import { blogResolvers } from '../resolvers/blog';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;

suite('Blog (database)', () => {
  let prisma: PrismaClient;
  const users: Record<string, { id: string; role: string }> = {};
  const Q = blogResolvers.Query as any;
  const M = blogResolvers.Mutation as any;
  const ctx = (who: string | null) => ({ prisma, user: who ? users[who] : null } as any);
  const article = (extra: Record<string, unknown> = {}) => ({
    kind: 'ARTICLE',
    title: 'Practising with a metronome',
    summary: 'Five steps to steady time.',
    body: '## Start slowly\n\nSet the metronome to 60 and play one scale. See [our courses](/courses).',
    category: 'PRACTICE',
    tags: ['Metronome', 'practice'],
    ...extra,
  });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    const old = new Date('2025-01-01T00:00:00Z');
    for (const [key, role] of [['teacher', 'TEACHER'], ['otherTeacher', 'TEACHER'], ['student', 'STUDENT'], ['admin', 'ADMIN']] as const) {
      const row = await prisma.user.create({
        data: { email: `${key}@blog.test`, role, createdAt: old, profile: { create: { displayName: key === 'teacher' ? 'Helene Bruneau' : null } } } as any,
      });
      users[key] = { id: row.id, role };
    }
    await prisma.teacherProfile.create({ data: { userId: users.teacher.id, instruments: ['Piano', 'Violin'], isPublic: true } as any });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  let postId = '';
  let slug = '';

  it('lets teachers and admins write, never students or visitors', async () => {
    await expect(M.saveBlogPost(null, { input: article() }, ctx('student'))).rejects.toThrow('FORBIDDEN');
    await expect(M.saveBlogPost(null, { input: article() }, ctx(null))).rejects.toThrow();
    const saved = await M.saveBlogPost(null, { input: article() }, ctx('teacher'));
    expect(saved.outcome).toBe('SAVED');
    expect(saved.post).toMatchObject({ status: 'DRAFT', slug: 'practising-with-a-metronome', tags: ['metronome', 'practice'], readingMinutes: 1, isMine: true });
    postId = saved.post.id;
    slug = saved.post.slug;
  });

  it('keeps drafts private to their author (and admins)', async () => {
    expect(await Q.blogPost(null, { slug }, ctx(null))).toBeNull();
    expect(await Q.blogPost(null, { slug }, ctx('student'))).toBeNull();
    expect(await Q.blogPost(null, { slug }, ctx('otherTeacher'))).toBeNull();
    expect(await Q.blogPost(null, { slug }, ctx('teacher'))).toMatchObject({ status: 'DRAFT' });
    expect(await Q.blogPost(null, { slug }, ctx('admin'))).toMatchObject({ status: 'DRAFT' });
    await expect(Q.myBlogPost(null, { id: postId }, ctx('otherTeacher'))).rejects.toThrow('Post not found');
    await expect(M.publishBlogPost(null, { id: postId }, ctx('otherTeacher'))).rejects.toThrow('Post not found');
    expect((await Q.blogPosts(null, { filter: { authorId: users.teacher.id } }, ctx(null))).totalCount).toBe(0);
  });

  it('publishes a clean post at once, with a fixed address and a short link', async () => {
    const result = await M.publishBlogPost(null, { id: postId }, ctx('teacher'));
    expect(result).toMatchObject({ outcome: 'PUBLISHED', messages: [] });
    expect(result.post.publishedAt).toBeTruthy();
    expect(result.post.url).toMatch(/\/blog\/practising-with-a-metronome$/);
    expect(result.post.shareUrl).toMatch(/\/b\/[0-9a-f]{8}$/);
    const list = await Q.blogPosts(null, { filter: { authorId: users.teacher.id } }, ctx(null));
    expect(list.totalCount).toBe(1);
    const shown = list.nodes[0];
    expect(shown.author).toEqual({ id: users.teacher.id, displayName: 'Helene Bruneau', imageUrl: null, isTeacher: true, teacherProfileId: expect.any(String), headline: 'Piano and violin teacher' });
    expect(JSON.stringify(shown)).not.toContain('@blog.test');
    expect(shown.heldReasons).toEqual([]);
    expect(await Q.blogPostByShortId(null, { shortId: result.post.shortId }, ctx(null))).toMatchObject({ slug });
    expect(await Q.blogAuthor(null, { id: users.teacher.id }, ctx(null))).toMatchObject({ displayName: 'Helene Bruneau' });
    expect(await Q.blogAuthor(null, { id: users.student.id }, ctx(null))).toBeNull();
    expect((await Q.blogPosts(null, { filter: { tag: 'Metronome', authorId: users.teacher.id } }, ctx(null))).totalCount).toBe(1);
    expect((await Q.blogPosts(null, { filter: { category: 'THEORY', authorId: users.teacher.id } }, ctx(null))).totalCount).toBe(0);
    // Search: every word, any order, any case, in title, text, tags or the writer's name.
    const found = async (search: string) => (await Q.blogPosts(null, { filter: { search, authorId: users.teacher.id } }, ctx(null))).totalCount;
    expect(await found('METRONOME practising')).toBe(1);
    expect(await found('#metronome')).toBe(1);
    expect(await found('bruneau')).toBe(1);
    expect(await found('metronome bassoon')).toBe(0);
    expect(await found('   ')).toBe(1);
    const decisions = await (prisma as any).moderationDecision.findMany({ where: { targetId: postId } });
    expect(decisions.map((d: any) => d.outcome)).toEqual(['ALLOW']);
  });

  it('keeps the address when the title of a published post changes', async () => {
    const result = await M.saveBlogPost(null, { id: postId, input: article({ title: 'Metronome practice in five steps' }) }, ctx('teacher'));
    expect(result.outcome).toBe('PUBLISHED');
    expect(result.post).toMatchObject({ slug, title: 'Metronome practice in five steps', status: 'PUBLISHED' });
    expect(result.post.contentUpdatedAt).toBeTruthy();
  });

  it('holds a change with a link to an unknown website until an admin releases it', async () => {
    const result = await M.saveBlogPost(null, { id: postId, input: article({ body: 'My own studio: https://my-teaching-site.ch' }) }, ctx('teacher'));
    expect(result.outcome).toBe('HELD');
    expect(result.messages).toEqual(['Links to other websites are checked by an admin first. (my-teaching-site.ch)']);
    expect(result.post.heldReasons).toEqual(result.messages);
    expect(await Q.blogPost(null, { slug }, ctx(null))).toBeNull();
    expect((await Q.blogPosts(null, { filter: { authorId: users.teacher.id } }, ctx(null))).totalCount).toBe(0);
    await expect(M.releaseBlogPost(null, { id: postId }, ctx('teacher'))).rejects.toThrow('FORBIDDEN');
    expect((await Q.adminBlogPosts(null, { status: 'HELD' }, ctx('admin'))).nodes.map((p: any) => p.id)).toEqual([postId]);

    const released = await M.releaseBlogPost(null, { id: postId }, ctx('admin'));
    expect(released).toMatchObject({ status: 'PUBLISHED', heldReasons: [] });
    expect(await Q.blogPost(null, { slug }, ctx(null))).toMatchObject({ body: 'My own studio: https://my-teaching-site.ch' });
    const audit = await prisma.adminAuditLog.findFirst({ where: { area: 'blog', action: 'release' } });
    expect(audit).toMatchObject({ actorId: users.admin.id, target: slug });
  });

  it('refuses a change with a threat and leaves the live post as it was', async () => {
    const result = await M.saveBlogPost(null, { id: postId, input: article({ body: 'K I L L  Y O U R S E L F' }) }, ctx('teacher'));
    expect(result.outcome).toBe('BLOCKED');
    expect(result.messages).toEqual(['Threats and calls to violence are not allowed.']);
    expect(await Q.blogPost(null, { slug }, ctx(null))).toMatchObject({ status: 'PUBLISHED', body: 'My own studio: https://my-teaching-site.ch' });
  });

  it('refuses to publish a draft with a shortened link, and images from other websites', async () => {
    const draft = await M.saveBlogPost(null, { input: { kind: 'POST', body: 'Free sheet music: https://bit.ly/abc', category: 'REPERTOIRE' } }, ctx('otherTeacher'));
    expect(draft.post.title).toBe('Free sheet music: https://bit.ly/abc');
    const result = await M.publishBlogPost(null, { id: draft.post.id }, ctx('otherTeacher'));
    expect(result.outcome).toBe('BLOCKED');
    expect(result.post.status).toBe('DRAFT');
    await expect(
      M.saveBlogPost(null, { input: { kind: 'POST', body: 'Look ![x](https://example.com/a.png)', category: 'NEWS' } }, ctx('otherTeacher')),
    ).rejects.toThrow('images from other websites');
  });

  it('gives a second post with the same title its own address', async () => {
    const second = await M.saveBlogPost(null, { input: article() }, ctx('admin'));
    expect(second.post.slug).toBe('practising-with-a-metronome-2');
  });

  it('lets admins remove a post, with the reason the author sees, for good', async () => {
    await expect(M.removeBlogPost(null, { id: postId, reason: 'Advertising' }, ctx('teacher'))).rejects.toThrow('FORBIDDEN');
    await expect(M.removeBlogPost(null, { id: postId, reason: ' ' }, ctx('admin'))).rejects.toThrow('Give the reason');
    const removed = await M.removeBlogPost(null, { id: postId, reason: 'Advertising for another platform' }, ctx('admin'));
    expect(removed).toMatchObject({ status: 'REMOVED', removedReason: 'Advertising for another platform' });
    expect(await Q.blogPost(null, { slug }, ctx(null))).toBeNull();
    expect(await Q.blogPost(null, { slug }, ctx('teacher'))).toMatchObject({ status: 'REMOVED', removedReason: 'Advertising for another platform' });
    await expect(M.publishBlogPost(null, { id: postId }, ctx('teacher'))).rejects.toThrow('removed');
    await expect(M.saveBlogPost(null, { id: postId, input: article() }, ctx('teacher'))).rejects.toThrow('removed');
    const decisions = await (prisma as any).moderationDecision.findMany({ where: { targetId: postId }, orderBy: { createdAt: 'asc' } });
    expect(decisions.map((d: any) => d.outcome)).toEqual(['ALLOW', 'ALLOW', 'HOLD', 'RELEASE', 'BLOCK', 'REMOVE']);
  });

  it('keeps every version and decision for the record (append-only)', async () => {
    const revisions = await (prisma as any).blogRevision.findMany({ where: { postId }, orderBy: { version: 'asc' } });
    expect(revisions.map((r: any) => r.version)).toEqual([1, 2, 3]);
    await expect((prisma as any).blogRevision.update({ where: { id: revisions[0].id }, data: { title: 'Changed' } })).rejects.toThrow('append-only');
    await expect((prisma as any).blogRevision.delete({ where: { id: revisions[0].id } })).rejects.toThrow('append-only');
    const decision = await (prisma as any).moderationDecision.findFirst({ where: { targetId: postId } });
    await expect((prisma as any).moderationDecision.delete({ where: { id: decision.id } })).rejects.toThrow('append-only');
    await expect(prisma.$executeRawUnsafe(`UPDATE "BlogPost" SET "status" = 'REMOVED', "removedAt" = NULL WHERE "id" = '${postId}'`)).rejects.toThrow();
  });

  it('lets an author take a post off the site and delete it', async () => {
    const draft = await M.saveBlogPost(null, { input: article({ title: 'Scales for beginners' }) }, ctx('teacher'));
    await M.publishBlogPost(null, { id: draft.post.id }, ctx('teacher'));
    const back = await M.unpublishBlogPost(null, { id: draft.post.id }, ctx('teacher'));
    expect(back.status).toBe('DRAFT');
    expect(await Q.blogPost(null, { slug: draft.post.slug }, ctx(null))).toBeNull();
    expect(await M.deleteBlogPost(null, { id: draft.post.id }, ctx('teacher'))).toBe(true);
    expect((await Q.myBlogPosts(null, {}, ctx('teacher'))).map((p: any) => p.id)).not.toContain(draft.post.id);
    expect(await Q.blogPost(null, { slug: draft.post.slug }, ctx('teacher'))).toBeNull();
  });

  it('lists published posts and the public pages for the sitemap', async () => {
    const live = await M.saveBlogPost(null, { input: article({ title: 'Reading rhythms' }) }, ctx('teacher'));
    await M.publishBlogPost(null, { id: live.post.id }, ctx('teacher'));
    const entries = await Q.sitemapEntries(null, {}, ctx(null));
    const paths = entries.map((entry: any) => entry.path);
    expect(paths).toContain('/blog/reading-rhythms');
    expect(paths).not.toContain(`/blog/${slug}`);
    expect(paths.some((path: string) => path.startsWith('/teachers/'))).toBe(true);
  });
});
