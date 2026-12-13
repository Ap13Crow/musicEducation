// Blog (docs/plans/blog.md): GraphQL fields and small helpers shared by the
// public pages (server) and the editor (client).

export const BLOG_AUTHOR_FIELDS = 'id displayName imageUrl isTeacher teacherProfileId headline';

export const BLOG_CARD_FIELDS = `
  id kind slug shortId title excerpt coverImageUrl coverImageAlt category categoryLabel tags readingMinutes commentCount publishedAt url
  author { ${BLOG_AUTHOR_FIELDS} }
`;

export const BLOG_POST_FIELDS = `
  id kind slug shortId title summary excerpt body coverImageUrl coverImageAlt category categoryLabel tags language status
  readingMinutes commentCount publishedAt contentUpdatedAt createdAt updatedAt url shareUrl isMine heldReasons removedReason
  author { ${BLOG_AUTHOR_FIELDS} }
`;

export const BLOG_KIND_LABELS: Record<string, string> = { POST: 'Post', ARTICLE: 'Article' };

export const BLOG_STATUS_LABELS: Record<string, string> = {
  DRAFT: 'Draft',
  PUBLISHED: 'Published',
  HELD: 'Waiting for a check',
  REMOVED: 'Removed by an admin',
  DELETED: 'Deleted',
};

export function formatBlogDate(value: string | null | undefined): string {
  if (!value) return '';
  return new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Zurich' });
}

export type BlogAuthor = { id: string; displayName: string; imageUrl: string | null; isTeacher: boolean; teacherProfileId: string | null; headline: string | null };

export type BlogCard = {
  id: string; kind: string; slug: string; shortId: string; title: string; excerpt: string; coverImageUrl: string | null; coverImageAlt: string | null;
  category: string; categoryLabel: string; tags: string[]; readingMinutes: number; commentCount: number; publishedAt: string | null; url: string; author: BlogAuthor;
};

// What the author sees after saving or publishing.
export function publishMessage(result: { outcome: string; messages: string[] }): { ok: boolean; text: string } {
  if (result.outcome === 'PUBLISHED') return { ok: true, text: 'Published - it is live on the blog.' };
  if (result.outcome === 'HELD') return { ok: false, text: `Saved, but an admin checks it before it appears: ${result.messages.join(' ')}` };
  if (result.outcome === 'BLOCKED') return { ok: false, text: `Not published: ${result.messages.join(' ')}` };
  return { ok: true, text: 'Saved.' };
}
