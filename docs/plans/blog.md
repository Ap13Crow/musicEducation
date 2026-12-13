# Blog — plan (2026-12-13)

Status: **plan, not built.** Today `/blog` is a placeholder with three hard-coded titles and no articles.

## 1. What the blog is for

1. **Discovery.** People search for "how to practise guitar every day", "how to digitise cassettes", "best beginner piano pieces". Useful articles bring them to MyMusic.Coach. The brand is all genres, so topics cover every style.
2. **Showing the teachers.** Articles written by our teachers, under their own names and linking to their profiles, are the most credible content we can offer. They also give teachers visibility.
3. **Showing what only we have.** The Library (Gallica scores, the Great 78 Project recordings with restored versions, Musopen, OpenScore) and the digitisation studio are unusual. "Library finds" and digitisation guides are content that competitors cannot copy.
4. **Leading somewhere.** Every article ends at something useful on the platform: a course, a teacher, a Library item, an event or the digitisation service. That's how a reader becomes a student.

## 2. What others do (research, 2026-12-13)

- **Pianote / Drumeo (Musora).** The blog "The Note" is run by a dedicated editor and main writer, with staff writers and paid freelance experts who pitch articles. Articles are free lessons that end in calls to action for a trial, and they cross-promote sister brands. Sources: [Pianote freelance writers](https://www.pianote.com/blog/pianote-freelance-writers/), [The Note](https://www.pianote.com/blog/musicianship/), [author page](https://www.pianote.com/blog/author/charmaine-li/).
- **Superprof.** A large multi-country blog with categories, one of them "Advice for tutors", and reading times. No visible author bylines. Source: [Superprof blog](https://www.superprof.com/blog/).
- **Fender Play / Yousician.** Short articles and videos form a one-stop shop around the product, plus product news. Sources: [Fender Play comparison](https://guitarworld.com/features/fender-play-vs-yousician), [RouteNote on Yousician](https://routenote.com/blog/wp-json/wp/v2/posts/87515).
- **Google's guidance.** Content must be written for people, not for rankings. Accurate bylines are strongly encouraged where readers expect them. AI use is fine if the result is helpful and the use is disclosed, while mass-generated pages for ranking count as spam. Trust matters most. Sources: [Creating helpful content](https://developers.google.com/search/docs/fundamentals/creating-helpful-content), [AI-generated content](https://developers.google.com/search/blog/2023/02/google-search-and-ai-content).
- **SEO practice.** Article structured data with author information, internal links with descriptive anchors, and refreshing older posts. Sources: [HubSpot](https://blog.hubspot.com/marketing/blog-search-engine-optimization), [DEV](https://dev.to/tsotne_bukiya_9b61b309e3c/blogging-seo-best-practices-that-actually-rank-2m8c).
- **Technology.** File-based MDX suits developer-only writing. A database-backed or headless CMS suits non-technical authors and draft/publish workflows. The choice depends on who writes. Sources: [Superblog](https://superblog.ai/blog/add-blog-to-nextjs/), [DEV: headless vs file-based](https://dev.to/prateekshaweb/choosing-the-right-cms-for-your-nextjs-site-headless-versus-file-based-51o7).

**Takeaways for us:**
- real authors (teachers) with bylines;
- one accountable editor;
- articles that teach something and link into the platform;
- a writing tool that non-developers can use.

## 3. Decisions recommended

| Question | Recommendation | Why |
|---|---|---|
| Where content lives | **Our own database and admin editor** (like the legal documents), not MDX in git and not an external CMS | Teachers and editors are not developers. Draft → review → publish and versioning already exist for `PolicyDocument`. No new service, no extra cost, no data leaving our servers. |
| Who writes | **Editors (admins)** and **teachers** as contributors. Students do not write. | Credibility and bylines. Teachers gain visibility. |
| Review | A teacher's article is **reviewed by an editor before publishing** | One accountable editor, as at Pianote. Protects quality and legal safety. |
| AI | Allowed as a writing aid. **The named human author is responsible.** No AI-invented authors, and AI help is disclosed. | Google's guidance; trust. |
| Comments | **None in v1.** Each article links to a Discussions thread. | Avoids moderating two places. |
| Languages | **English first**, with a language field from day one | The site's audience is international. `hreflang` translations come later. |
| Paid contributions | Not in v1. Revisit once there are readers. | Keep it simple. |

## 4. Product

### Public pages

- **`/blog`:**
  - a featured article and the latest articles, with filters by category and by instrument or style (the tags reuse `lib/musicVocabulary.ts`);
  - pagination;
  - each card shows the reading time and the author.
- **`/blog/[slug]`:**
  - the article, with author box (photo, short bio, link to the teacher profile and "Book a lesson");
  - publish and update dates;
  - related articles, chosen by tags;
  - a closing call to action that matches the topic.
- **`/blog/author/[id]`:** every article by one author. A teacher's profile also lists their articles.
- **`/blog/rss.xml`:** an RSS feed.
- **Sitemap** entries, **Open Graph** images and `Article` **JSON-LD** with author and dates.
- **Embeds inside articles:** cards for Library items, courses, teachers and events, written as short codes (for example `[[library:b64a7bafe8]]`). They are rendered live, so prices and titles stay current. They also give strong internal links. YouTube embeds use privacy-enhanced mode.

### Categories (fixed list, editable later)

- Practice and technique
- Learning strategy
- For parents
- Teachers' corner (teacher interviews and teaching tips)
- Library finds (stories behind scores and 78s, with the player embedded)
- Preserving recordings (digitisation, storing tapes and records)
- Events and concerts
- Platform news

### Writing (admin and teacher)

- **Where:**
  - a new admin tab **"Blog"**: list by status, editor, review queue;
  - for teachers, **Dashboard → My articles**.
- **The editor:**
  - Markdown with a live preview;
  - image upload (the existing signed upload, stored in our media store);
  - the cover image and its alt text;
  - the short codes;
  - fields for SEO title, description and slug;
  - a reading time calculated automatically.
- **Statuses:**
  - `DRAFT → IN_REVIEW → SCHEDULED/PUBLISHED → ARCHIVED`;
  - an editor can send an article back with a note;
  - teachers can never publish directly.
- **Every save is a revision** (append-only), with the audit log, like the legal documents. A published article can be updated, and the update date is shown.

## 5. Data model (sketch)

- `BlogPost`: `id, slug (unique), language, status, title, excerpt, coverImage, coverAlt, category, tags[], authorId, editorId, seoTitle, seoDescription, publishedAt, scheduledAt, updatedAt, readingMinutes, currentRevisionId`
- `BlogRevision`: `id, postId, body (markdown), title, excerpt, createdById, createdAt, note`. Append-only.
- `BlogReviewEvent`: submitted, sent back, approved, published, archived, each with actor and note. Append-only.

## 6. Legal and privacy (update with the feature, see CLAUDE.md)

- **Terms of use:** articles are "content you upload" (section 7). Add that editors may edit articles for length and clarity with the author's approval, and that the author keeps their rights but grants the publishing licence.
- **Privacy policy:** author profiles are public, and we count article views without cookies.

## 7. Measuring

- Server-side view counts and clicks on the closing call to action, with no cookies and no third-party analytics, in line with the privacy policy.
- An admin view: views per article, readers who went on to a course, teacher or Library item, and articles that have not been updated for 12 months.

## 7a. Technology

Everything runs in the stack we already operate. No new service, no external CMS, no third-party scripts.

| Part | Technology | Notes |
|---|---|---|
| Storage | **PostgreSQL** via Prisma: `BlogPost`, `BlogRevision`, `BlogReviewEvent` | Idempotent SQL in `deploy/database/identity/`. Revisions and review events are append-only, with database triggers as for `OrderEvent`. |
| API | The existing **GraphQL API** (Express/Apollo) | Public: `blogPosts(filter, page)` and `blogPost(slug)`. Authors: `saveBlogDraft`, `submitBlogPost`. Editors: `sendBackBlogPost`, `publishBlogPost` (now or scheduled), `archiveBlogPost`. Roles come from Keycloak: ADMIN = editor, TEACHER = author. Every action goes to the admin audit log. |
| Pages | **Next.js 15 App Router, rendered on the server** | `/blog` and `/blog/[slug]` are server components with `generateMetadata` (title, description, canonical, Open Graph), like `/library/[id]` today. Cached pages are refreshed when an article is published or updated, so readers and search engines get finished HTML that loads fast. |
| Article text | **Markdown**, rendered on the server with **unified/remark** (`remark-parse`, `remark-gfm`, `rehype-sanitize`, `rehype-react`) | Headings, lists, quotes, tables and images. Raw HTML is never rendered, so articles cannot inject scripts. Today's `MiniMarkdown` is too small for articles. |
| Short codes | A small remark plugin | `[[library:shortId]]`, `[[course:slug]]`, `[[teacher:id]]`, `[[event:id]]` and `[[youtube:id]]` become live cards, loaded on the server (current titles and prices). YouTube uses youtube-nocookie.com. |
| Editor | **Markdown with a formatting toolbar and side-by-side preview** (CodeMirror 6), plus buttons that insert the short codes | Safe, light, and revisions stay readable. If teachers find Markdown too technical, a WYSIWYG editor (TipTap) that saves Markdown can replace it without changing anything else. |
| Images | The existing **signed upload**, stored in our **Garage S3** store (content-addressed, like Library media) | Served at several sizes through Next.js `<Image>`. Alt text is required before an article can be submitted. Maximum 10 MB per image. |
| Link previews | `opengraph-image.tsx` (Next.js `ImageResponse`) | An automatic share image with title, author and category, unless the article has its own cover. |
| SEO | `Article` JSON-LD (author, dates, image), **`sitemap.xml` and `robots.txt` for the whole site** (neither exists today), RSS at `/blog/rss.xml` | The sitemap also lists courses, teachers, events and public Library items, which helps every page, not only the blog. |
| Scheduling | A job in the existing **worker** scheduler | Publishes scheduled articles on time and refreshes the pages. |
| Search | The existing **site search** (Postgres full-text) | Articles appear in the site search next to courses, teachers and Library items. |
| E-mails | The existing **mail outbox** | An editor is told when an article is submitted, and the author when it is sent back or published. New articles go into the weekly student digest (slice 4). |
| Measuring | Server-side counters in Postgres | One view per article per day per visitor (IP hash with daily salt, no cookie), bots excluded by user agent. Clicks on the closing call to action are counted the same way. |
| Tests | Jest unit tests, database tests, Playwright | Unit: slugs, reading time, short codes, sanitising. Database: the draft → review → publish workflow, permissions, revisions. Playwright: blog pages, rendered for search engines. |

### How it works, step by step

**A teacher writes** (slice 2):
1. Dashboard → My articles → New. They choose a category and tags, and write in the editor with a live preview.
2. They insert a Library recording or one of their courses with a button.
3. Every save creates a revision.
4. "Submit for review" locks the article for the teacher. Editors get an e-mail, and the article appears in Admin → Blog → Review.

**An editor reviews:**
1. They read the article in the preview, exactly as it will look.
2. They can edit it, which creates a revision shown as "edited by the editor".
3. Then they either send it back with a note, which reopens it for the teacher with an e-mail, or publish it now or schedule it for a date.

**Publishing:**
- The article gets its URL and appears on `/blog`, the author's page, the teacher profile, the sitemap and RSS.
- The page is generated on the server.
- Later corrections go through the same flow, and the article shows "Updated on …".

**A reader:**
1. They find the article through search, a shared link or the site.
2. They read it with the embedded players and cards.
3. They see the author box ("Book a lesson with …") and an offer that matches the topic, for example a course, the digitisation service or the Library.

### Effort (rough)

- Slice 1 (editor, public blog, SEO, sitemap/robots): about 3 to 4 working days.
- Slice 2 (teacher contributions, review, e-mails, legal updates): about 2 days.
- Slice 3 (embeds): about 1 to 2 days.
- Slice 4 (digest and measuring): about 1 day.
- Each slice is a separate PR with tests and screenshots.

## 8. Slices

1. **Editor and public blog.**
   - Model, admin "Blog" tab with editor and revisions, `/blog`, `/blog/[slug]`, categories and tags;
   - JSON-LD, RSS, sitemap, OG image;
   - the three placeholder titles are removed.
2. **Teacher contributions.**
   - "My articles" for teachers, the review queue, e-mails on submit and decision;
   - articles on teacher profiles;
   - updates to the terms and privacy policy.
3. **Embeds.** Library, course, teacher and event cards; YouTube.
4. **Reach.** New articles in the weekly student digest; an optional newsletter later; the measuring view.
5. **Languages.** Translations linked by `hreflang`.

## 9. Launch content (first 8 articles, before announcing)

1. How to build a daily practice routine that lasts (any instrument)
2. Learning music as an adult: where to start
3. How to choose a music teacher - and what to ask in the first lesson
4. Library find: the sound of 1910s dance bands, from the Great 78 Project
5. Old cassettes and records at home? How to store them, and when to digitise
6. Practising with a metronome without hating it
7. For parents: supporting a child who learns an instrument
8. Teacher interview: one of our teachers on how they teach (repeated as a series)

## 10. Open questions for the owner

- Who is the editor at launch, and who writes the first articles?
- Should teachers be invited to write from the start (slice 2 right after slice 1)?
- Languages after English: German and French first?
- Newsletter: yes or no for 2027?
