// Blog slice 2 end to end against a real PostgreSQL with every migration
// applied (docs/plans/blog.md): every signed-in user comments and replies,
// the filter holds or refuses, 3 reports hide a comment, admins release,
// remove, dismiss reports, add rules and block people, and the post author
// and the person replied to are e-mailed once. Runs only with
// TEST_DATABASE_URL set, e.g. TEST_DATABASE_URL=postgresql://... npx jest blogComments.db

import { PrismaClient } from '@my-music-coach/database';
import { blogResolvers } from '../resolvers/blog';
import { blogCommentResolvers, REPORTED_HOLD_MESSAGE } from '../resolvers/blogComments';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;

suite('Blog comments (database)', () => {
  let prisma: PrismaClient;
  const users: Record<string, { id: string; role: string }> = {};
  const PM = blogResolvers.Mutation as any;
  const PQ = blogResolvers.Query as any;
  const Q = blogCommentResolvers.Query as any;
  const M = blogCommentResolvers.Mutation as any;
  const ctx = (who: string | null) => ({ prisma, user: who ? users[who] : null } as any);
  let postId = '';
  let slug = '';
  const blogMails = () => (prisma as any).mailOutboxMessage.findMany({ where: { kind: 'BLOG', recipients: { hasSome: Object.keys(users).map((key) => `${key}@comments.test`) } }, orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    const old = new Date('2025-01-01T00:00:00Z');
    const people = [['author', 'TEACHER', 'Helene Bruneau'], ['anna', 'STUDENT', 'Anna'], ['ben', 'STUDENT', 'Ben'], ['cleo', 'STUDENT', 'Cleo'], ['dan', 'STUDENT', 'Dan'], ['quiet', 'STUDENT', 'Quiet'], ['admin', 'ADMIN', 'Team']] as const;
    for (const [key, role, name] of people) {
      const row = await prisma.user.create({
        data: { email: `${key}@comments.test`, role, createdAt: old, profile: { create: { displayName: name, blogCommentEmailEnabled: key !== 'quiet' } } } as any,
      });
      users[key] = { id: row.id, role };
    }
    const saved = await PM.saveBlogPost(null, { input: { kind: 'ARTICLE', title: 'Scales every day', body: 'Play one scale a day, slowly.', category: 'PRACTICE' } }, ctx('author'));
    const published = await PM.publishBlogPost(null, { id: saved.post.id }, ctx('author'));
    expect(published.outcome).toBe('PUBLISHED');
    postId = saved.post.id;
    slug = saved.post.slug;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  let annaComment = '';

  it('lets every signed-in user comment, not visitors; the post author is e-mailed', async () => {
    expect(await Q.blogCommentAccess(null, {}, ctx(null))).toEqual({ canComment: false, reason: 'SIGN_IN' });
    expect(await Q.blogCommentAccess(null, {}, ctx('anna'))).toEqual({ canComment: true, reason: null });
    await expect(M.addBlogComment(null, { postId, body: 'Hello' }, ctx(null))).rejects.toThrow();
    const result = await M.addBlogComment(null, { postId, body: '  Thank you - I will try it with G major.\n\n\n\nReally.  ' }, ctx('anna'));
    expect(result.outcome).toBe('VISIBLE');
    expect(result.comment).toMatchObject({ body: 'Thank you - I will try it with G major.\n\nReally.', status: 'VISIBLE', isMine: true, byPostAuthor: false });
    annaComment = result.comment.id;
    const mails = await blogMails();
    expect(mails).toHaveLength(1);
    expect(mails[0].recipients).toEqual(['author@comments.test']);
    expect(mails[0].subject).toBe('New comment on "Scales every day"');
    expect(mails[0].html).toContain(`/blog/${slug}#comment-${annaComment}`);
    expect((await PQ.blogPost(null, { slug }, ctx(null))).commentCount).toBe(1);
  });

  it('threads replies one level deep and e-mails the person replied to and the post author once each', async () => {
    const reply = await M.addBlogComment(null, { postId, parentId: annaComment, body: 'Same here, Anna!' }, ctx('ben'));
    expect(reply.comment.parentId).toBe(annaComment);
    // A reply to a reply joins the same thread.
    const deeper = await M.addBlogComment(null, { postId, parentId: reply.comment.id, body: 'Me too.' }, ctx('cleo'));
    expect(deeper.comment.parentId).toBe(annaComment);
    // The post author answering does not e-mail themselves.
    await M.addBlogComment(null, { postId, parentId: annaComment, body: 'Great choice - G major is a good start.' }, ctx('author'));
    const mails = await blogMails();
    const subjects = mails.slice(1).map((mail: any) => `${mail.recipients[0]} | ${mail.subject}`);
    expect(subjects).toEqual([
      'anna@comments.test | Ben replied to your comment on "Scales every day"',
      'author@comments.test | New comment on "Scales every day"',
      'anna@comments.test | Cleo replied to your comment on "Scales every day"',
      'author@comments.test | New comment on "Scales every day"',
      'anna@comments.test | Helene Bruneau replied to your comment on "Scales every day"',
    ]);
    const thread = await Q.blogComments(null, { postId }, ctx(null));
    expect(thread).toHaveLength(1);
    expect(thread[0].replies.map((r: any) => r.body)).toEqual(['Same here, Anna!', 'Me too.', 'Great choice - G major is a good start.']);
    expect(thread[0].replies[2].byPostAuthor).toBe(true);
  });

  it('respects the e-mail setting', async () => {
    const before = (await blogMails()).length;
    const quietComment = await M.addBlogComment(null, { postId, body: 'I practise at night.' }, ctx('quiet'));
    await M.addBlogComment(null, { postId, parentId: quietComment.comment.id, body: 'Headphones help!' }, ctx('dan'));
    const mails = (await blogMails()).slice(before);
    expect(mails.map((mail: any) => mail.recipients[0])).toEqual(['author@comments.test', 'author@comments.test']);
  });

  it('holds insults and unknown links, refuses hate, and shows held comments only to their writer', async () => {
    const before = (await blogMails()).length;
    const held = await M.addBlogComment(null, { postId, body: 'Cheap lessons at https://cheap-lessons.example.com' }, ctx('dan'));
    expect(held.outcome).toBe('HELD');
    expect(held.messages.join(' ')).toContain('checked by an admin');
    const refused = await M.addBlogComment(null, { postId, body: 'I will kill you' }, ctx('dan'));
    expect(refused).toMatchObject({ outcome: 'BLOCKED', comment: null });
    expect(await (prisma as any).blogComment.count({ where: { body: 'I will kill you' } })).toBe(0);
    const publicThread = await Q.blogComments(null, { postId }, ctx(null));
    expect(publicThread.some((c: any) => c.id === held.comment.id)).toBe(false);
    const ownThread = await Q.blogComments(null, { postId }, ctx('dan'));
    expect(ownThread.find((c: any) => c.id === held.comment.id)).toMatchObject({ status: 'HELD' });
    expect((await blogMails()).length).toBe(before);

    // The admin releases it: now visible, and the post author is told once.
    await M.releaseBlogComment(null, { id: held.comment.id }, ctx('admin'));
    expect((await blogMails()).length).toBe(before + 1);
    await expect(M.releaseBlogComment(null, { id: held.comment.id }, ctx('admin'))).rejects.toThrow('Only a held comment');
  });

  it('slows down people who comment too fast', async () => {
    // Cleo already wrote one reply this minute; 4 more reach the limit of 5.
    for (let i = 0; i < 4; i += 1) await M.addBlogComment(null, { postId, body: `Practice note number ${i} about scales` }, ctx('cleo'));
    await expect(M.addBlogComment(null, { postId, body: 'One more about arpeggios' }, ctx('cleo'))).rejects.toThrow('commenting very fast');
  });

  it('hides a comment after 3 reports, once per person, never your own', async () => {
    const target = (await M.addBlogComment(null, { postId, body: 'Scales are boring, skip them.' }, ctx('dan'))).comment.id;
    await expect(M.reportBlogComment(null, { id: target, reason: 'SPAM' }, ctx('dan'))).rejects.toThrow('your own');
    await M.reportBlogComment(null, { id: target, reason: 'HARASSMENT' }, ctx('anna'));
    await M.reportBlogComment(null, { id: target, reason: 'HARASSMENT' }, ctx('anna'));
    await M.reportBlogComment(null, { id: target, reason: 'OFF_TOPIC' }, ctx('ben'));
    expect((await Q.blogComments(null, { postId }, ctx('anna'))).find((c: any) => c.id === target)).toMatchObject({ reportedByMe: true });
    let row = await (prisma as any).blogComment.findUnique({ where: { id: target } });
    expect(row).toMatchObject({ status: 'VISIBLE', reportCount: 2 });
    await M.reportBlogComment(null, { id: target, reason: 'SPAM' }, ctx('author'));
    row = await (prisma as any).blogComment.findUnique({ where: { id: target } });
    expect(row).toMatchObject({ status: 'HELD', reportCount: 3, heldReasons: [REPORTED_HOLD_MESSAGE] });

    // An edit does not get it past the readers' reports.
    const edited = await M.editBlogComment(null, { id: target, body: 'Scales are hard, but worth it.' }, ctx('dan'));
    expect(edited.outcome).toBe('HELD');

    expect((await Q.adminBlogComments(null, { status: 'REPORTED' }, ctx('admin'))).nodes.some((c: any) => c.id === target)).toBe(false);
    const queue = await Q.adminBlogComments(null, { status: 'HELD' }, ctx('admin'));
    const item = queue.nodes.find((c: any) => c.id === target);
    expect(item.reports.map((r: any) => r.reason)).toEqual(['HARASSMENT', 'OFF_TOPIC', 'SPAM']);
    expect(item.post).toMatchObject({ slug });
    await expect(Q.adminBlogComments(null, {}, ctx('anna'))).rejects.toThrow('FORBIDDEN');

    await M.releaseBlogComment(null, { id: target }, ctx('admin'));
    row = await (prisma as any).blogComment.findUnique({ where: { id: target } });
    expect(row).toMatchObject({ status: 'VISIBLE', reportCount: 0 });
    expect(await (prisma as any).blogCommentReport.count({ where: { commentId: target, resolvedAt: null } })).toBe(0);
  });

  it('lets admins dismiss reports and remove comments with a reason the writer is e-mailed', async () => {
    const target = (await M.addBlogComment(null, { postId, body: 'My teacher says scales are optional.' }, ctx('ben'))).comment.id;
    await M.reportBlogComment(null, { id: target, reason: 'OTHER' }, ctx('anna'));
    expect((await Q.adminBlogComments(null, { status: 'REPORTED' }, ctx('admin'))).nodes.map((c: any) => c.id)).toContain(target);
    const dismissed = await M.dismissBlogCommentReports(null, { id: target }, ctx('admin'));
    expect(dismissed).toMatchObject({ status: 'VISIBLE', reportCount: 0 });

    const removed = await M.removeBlogComment(null, { id: annaComment, reason: 'Contains a private phone number.' }, ctx('admin'));
    expect(removed).toMatchObject({ status: 'REMOVED', removedReason: 'Contains a private phone number.' });
    const mail = (await blogMails()).at(-1);
    expect(mail.recipients).toEqual(['anna@comments.test']);
    expect(mail.subject).toBe('Your comment on "Scales every day" was removed');
    expect(mail.html).toContain('Contains a private phone number.');
    // It had replies: the thread keeps a placeholder with no text and no name.
    const thread = await Q.blogComments(null, { postId }, ctx('ben'));
    const placeholder = thread.find((c: any) => c.id === annaComment);
    expect(placeholder).toMatchObject({ status: 'REMOVED', body: '', removedReason: null });
    expect(placeholder.author.displayName).toBe('');
    expect(placeholder.replies.length).toBe(3);
    expect(await (prisma as any).moderationDecision.count({ where: { targetType: 'BLOG_COMMENT', targetId: annaComment, outcome: 'REMOVE' } })).toBe(1);
    expect(await (prisma as any).adminAuditLog.count({ where: { area: 'blog', action: 'remove-comment', target: { endsWith: annaComment } } })).toBe(1);
  });

  it('lets writers edit and delete their own comments only', async () => {
    const own = (await M.addBlogComment(null, { postId, body: 'Typo in my comment' }, ctx('ben'))).comment.id;
    await expect(M.editBlogComment(null, { id: own, body: 'Hijacked' }, ctx('anna'))).rejects.toThrow('Comment not found');
    const edited = await M.editBlogComment(null, { id: own, body: 'No typo in my comment' }, ctx('ben'));
    expect(edited.comment).toMatchObject({ body: 'No typo in my comment' });
    expect(edited.comment.editedAt).toBeTruthy();
    await expect(M.deleteBlogComment(null, { id: own }, ctx('anna'))).rejects.toThrow('Comment not found');
    expect(await M.deleteBlogComment(null, { id: own }, ctx('ben'))).toBe(true);
    expect((await Q.blogComments(null, { postId }, ctx('ben'))).some((c: any) => c.id === own)).toBe(false);
  });

  it('applies admin rules to new comments and blocks people from commenting', async () => {
    await expect(M.saveModerationRule(null, { input: { kind: 'TEXT', pattern: '(', action: 'HOLD', category: 'SPAM' } }, ctx('admin'))).rejects.toThrow('not a valid pattern');
    await expect(M.saveModerationRule(null, { input: { kind: 'TEXT', pattern: 'casino', action: 'ALLOW', category: 'SPAM' } }, ctx('admin'))).rejects.toThrow('Only domains');
    const rule = await M.saveModerationRule(null, { input: { kind: 'TEXT', pattern: 'casino', action: 'BLOCK', category: 'spam' } }, ctx('admin'));
    expect(rule).toMatchObject({ kind: 'TEXT', action: 'BLOCK', category: 'SPAM', enabled: true });
    const domain = await M.saveModerationRule(null, { input: { kind: 'DOMAIN', pattern: 'https://www.Music-Shop.example/path', action: 'ALLOW', category: 'SHOP' } }, ctx('admin'));
    expect(domain.pattern).toBe('music-shop.example');
    expect((await M.addBlogComment(null, { postId, body: 'Best casino bonus' }, ctx('anna'))).outcome).toBe('BLOCKED');
    expect((await M.addBlogComment(null, { postId, body: 'I bought my metronome at https://music-shop.example' }, ctx('anna'))).outcome).toBe('VISIBLE');
    expect((await Q.adminModerationRules(null, {}, ctx('admin'))).length).toBe(2);
    expect(await M.deleteModerationRule(null, { id: rule.id }, ctx('admin'))).toBe(true);

    await expect(M.blockBlogCommenter(null, { userId: users.admin.id, reason: 'x' }, ctx('admin'))).rejects.toThrow('Admins cannot');
    await M.blockBlogCommenter(null, { userId: users.dan.id, reason: 'Repeated spam.' }, ctx('admin'));
    expect(await Q.blogCommentAccess(null, {}, ctx('dan'))).toEqual({ canComment: false, reason: 'BLOCKED' });
    await expect(M.addBlogComment(null, { postId, body: 'Hello again' }, ctx('dan'))).rejects.toThrow('cannot comment');
    const bans = await Q.adminBlogCommentBans(null, {}, ctx('admin'));
    expect(bans).toHaveLength(1);
    expect(bans[0]).toMatchObject({ reason: 'Repeated spam.', user: { displayName: 'Dan' } });
    await M.unblockBlogCommenter(null, { userId: users.dan.id }, ctx('admin'));
    expect((await Q.blogCommentAccess(null, {}, ctx('dan'))).canComment).toBe(true);
  });

  it('shows admins the service status and the latest check per comment, and lets them set the threshold', async () => {
    const status = await Q.adminModerationStatus(null, {}, ctx('admin'));
    expect(status).toMatchObject({ enabled: false, ready: false, holdThreshold: 0.8 });
    await expect(M.setModerationHoldThreshold(null, { value: 0.3 }, ctx('admin'))).rejects.toThrow('between 0.5 and 0.99');
    await expect(M.setModerationHoldThreshold(null, { value: 0.7 }, ctx('anna'))).rejects.toThrow('FORBIDDEN');
    expect((await M.setModerationHoldThreshold(null, { value: 0.7 }, ctx('admin'))).holdThreshold).toBe(0.7);
    expect((await Q.adminModerationStatus(null, {}, ctx('admin'))).holdThreshold).toBe(0.7);
    const held = await M.addBlogComment(null, { postId, body: 'You will regret this, I know where you teach.' }, ctx('ben'));
    expect(held.outcome).toBe('HELD');
    const queue = await Q.adminBlogComments(null, { status: 'HELD' }, ctx('admin'));
    expect(queue.nodes.find((c: any) => c.id === held.comment.id).checkDetails).toEqual(['REGEX · THREAT_HINT · you will regret this']);
  });

  it('closes comments when the post goes off the blog, and e-mails the author when an admin removes the post', async () => {
    await PM.removeBlogPost(null, { id: postId, reason: 'Copied from another website.' }, ctx('admin'));
    expect(await Q.blogComments(null, { postId }, ctx(null))).toEqual([]);
    await expect(M.addBlogComment(null, { postId, body: 'Still here?' }, ctx('anna'))).rejects.toThrow('Post not found');
    const mail = (await blogMails()).at(-1);
    expect(mail).toMatchObject({ recipients: ['author@comments.test'], subject: 'Your post "Scales every day" was removed' });
  });
});
