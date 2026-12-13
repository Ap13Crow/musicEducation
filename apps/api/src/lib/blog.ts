// Blog (docs/plans/blog.md): posts and articles by teachers and admins.
// Pure helpers, unit-tested: categories, validation, slugs, reading time.

export const BLOG_KINDS = ['POST', 'ARTICLE'] as const;
export type BlogKind = (typeof BLOG_KINDS)[number];

export const BLOG_STATUSES = ['DRAFT', 'PUBLISHED', 'HELD', 'REMOVED', 'DELETED'] as const;
export type BlogStatus = (typeof BLOG_STATUSES)[number];

export const BLOG_CATEGORIES = [
  { id: 'PRACTICE', label: 'Practice' },
  { id: 'TECHNIQUE', label: 'Technique' },
  { id: 'REPERTOIRE', label: 'Repertoire' },
  { id: 'THEORY', label: 'Theory and ear training' },
  { id: 'PERFORMANCE', label: 'Performance' },
  { id: 'LEARNING', label: 'Learning and teaching' },
  { id: 'INSTRUMENTS', label: 'Instruments and gear' },
  { id: 'LIBRARY', label: 'From the Library' },
  { id: 'RECORDINGS', label: 'Recordings and digitisation' },
  { id: 'NEWS', label: 'News' },
] as const;
export type BlogCategory = (typeof BLOG_CATEGORIES)[number]['id'];

export const BLOG_LANGUAGES = ['en', 'de', 'fr', 'it', 'es'] as const;

export const BLOG_LIMITS = {
  title: 140,
  summary: 300,
  postBody: 5_000,
  articleBody: 60_000,
  tags: 8,
  tag: 30,
  coverAlt: 200,
  removedReason: 500,
} as const;

export function isBlogKind(value: unknown): value is BlogKind {
  return BLOG_KINDS.includes(value as BlogKind);
}

export function isBlogCategory(value: unknown): value is BlogCategory {
  return BLOG_CATEGORIES.some((category) => category.id === value);
}

export function blogCategoryLabel(id: string): string {
  return BLOG_CATEGORIES.find((category) => category.id === id)?.label ?? id;
}

export type BlogDraftInput = {
  kind: string;
  title?: string | null;
  summary?: string | null;
  body: string;
  coverImageUrl?: string | null;
  coverImageAlt?: string | null;
  category: string;
  tags?: string[] | null;
  language?: string | null;
};

export type CleanBlogDraft = {
  kind: BlogKind;
  title: string;
  summary: string | null;
  body: string;
  coverImageUrl: string | null;
  coverImageAlt: string | null;
  category: BlogCategory;
  tags: string[];
  language: string;
};

const collapse = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();

// A post without a title takes its first words as one (for the page title,
// the link preview and the slug).
export function titleFromBody(body: string, max = 70): string {
  const text = plainText(body).replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > 30 ? cut.slice(0, space) : cut).replace(/[\s,.;:!?-]+$/, '')}…`;
}

// Validates what an author saves. Returns the cleaned draft or the first
// problem, written for the author.
export function validateBlogDraft(input: BlogDraftInput): { ok: true; draft: CleanBlogDraft } | { ok: false; error: string } {
  if (!isBlogKind(input.kind)) return { ok: false, error: 'Choose post or article.' };
  if (!isBlogCategory(input.category)) return { ok: false, error: 'Choose a category.' };
  const body = (input.body ?? '').replace(/\r\n/g, '\n').trim();
  if (!body) return { ok: false, error: 'Write something first.' };
  const maxBody = input.kind === 'ARTICLE' ? BLOG_LIMITS.articleBody : BLOG_LIMITS.postBody;
  if (body.length > maxBody) {
    return { ok: false, error: input.kind === 'ARTICLE' ? `An article can have up to ${maxBody.toLocaleString('en')} characters.` : `A post can have up to ${maxBody.toLocaleString('en')} characters - make it an article if you need more.` };
  }
  let title = collapse(input.title);
  if (!title) {
    if (input.kind === 'ARTICLE') return { ok: false, error: 'An article needs a title.' };
    title = titleFromBody(body);
  }
  if (title.length > BLOG_LIMITS.title) return { ok: false, error: `The title can have up to ${BLOG_LIMITS.title} characters.` };
  const summary = collapse(input.summary) || null;
  if (summary && summary.length > BLOG_LIMITS.summary) return { ok: false, error: `The summary can have up to ${BLOG_LIMITS.summary} characters.` };
  const coverImageUrl = collapse(input.coverImageUrl) || null;
  const coverImageAlt = collapse(input.coverImageAlt) || null;
  if (coverImageUrl && !coverImageAlt) return { ok: false, error: 'Describe the cover image in a few words (for people who cannot see it).' };
  if (coverImageAlt && coverImageAlt.length > BLOG_LIMITS.coverAlt) return { ok: false, error: 'The image description is too long.' };
  const tags = [...new Set((input.tags ?? []).map((tag) => collapse(tag).replace(/^#/, '').toLowerCase()).filter(Boolean))];
  if (tags.length > BLOG_LIMITS.tags) return { ok: false, error: `Use up to ${BLOG_LIMITS.tags} tags.` };
  if (tags.some((tag) => tag.length > BLOG_LIMITS.tag)) return { ok: false, error: `A tag can have up to ${BLOG_LIMITS.tag} characters.` };
  const language = BLOG_LANGUAGES.includes((input.language ?? 'en') as (typeof BLOG_LANGUAGES)[number]) ? (input.language ?? 'en') : 'en';
  return {
    ok: true,
    draft: { kind: input.kind, title, summary, body, coverImageUrl, coverImageAlt, category: input.category, tags, language },
  };
}

// Markdown to plain text, for summaries, reading time and the filter's view
// of link text.
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[[^\]]*\]\]/g, ' ')
    // List markers and rules at the start of a line; hyphens inside words
    // and links ("helene-piano.ch") stay.
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/^\s*(?:-{3,}|\*{3,})\s*$/gm, ' ')
    .replace(/[#>*`~|]+/g, ' ')
    .replace(/(^|\s)_+|_+(\s|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

export function readingMinutes(markdown: string): number {
  const words = plainText(markdown).split(' ').filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

// The description for link previews and the blog list: the summary, or the
// first sentences of the text.
export function excerpt(markdown: string, summary: string | null | undefined, max = 200): string {
  if (summary) return summary;
  const text = plainText(markdown);
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > 80 ? space : max).replace(/[\s,.;:!?-]+$/, '')}…`;
}

const TRANSLITERATE: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', æ: 'ae', ø: 'o', å: 'a', œ: 'oe', ł: 'l', đ: 'd' };

export function slugify(title: string, max = 70): string {
  const ascii = title
    .toLowerCase()
    .replace(/[äöüßæøåœłđ]/g, (ch) => TRANSLITERATE[ch] ?? ch)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!ascii) return 'post';
  if (ascii.length <= max) return ascii;
  const cut = ascii.slice(0, max);
  const dash = cut.lastIndexOf('-');
  return dash > 20 ? cut.slice(0, dash) : cut;
}

// The first free slug: "title", then "title-2", "title-3", …
export function uniqueSlug(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function blogPostUrl(appUrl: string, slug: string): string {
  return `${appUrl.replace(/\/$/, '')}/blog/${slug}`;
}

export function blogShortUrl(appUrl: string, shortId: string): string {
  return `${appUrl.replace(/\/$/, '')}/b/${shortId}`;
}
