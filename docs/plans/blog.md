# Blog — plan (2026-12-13, revised with the owner's decisions)

Status: **plan, not built.** Today `/blog` is a placeholder with three hard-coded titles and no articles.

## 1. What the blog is for

1. **Discovery.** Useful posts and articles ("how to practise guitar every day", "how to digitise cassettes") bring people to MyMusic.Coach from search and social media, in every style.
2. **Teachers' voice.** Teachers write under their own name, linked to their profile, their courses and "Book a lesson". This is credible content, and it gives them visibility.
3. **What only we have.** Library finds (Gallica scores, the Great 78 Project with restored versions) and digitisation guides.
4. **Conversation.** Students comment and discuss. Every post leads on to a course, a teacher, a Library item, an event or the digitisation service.

## 2. Decisions (owner, 2026-12-13)

| Topic | Decision |
|---|---|
| Who writes | **Teachers and admins** create and publish posts and articles. **No editor approval.** Teachers are already approved to publish courses and teach their own students, so they publish directly. |
| Who comments | **Students** (every signed-in account) comment on posts and reply to comments, including other students' comments. Teachers and admins can comment too. Visitors who are not signed in can read but not comment. |
| Sharing | Every post and article has a **public, shareable link** that works on Facebook, TikTok, Instagram, WhatsApp, X, LinkedIn and others. |
| Moderation | **Admins remove** whole posts or articles, and individual comments. Authors can edit or delete their own posts and comments. |
| Filter up front | Every post, article and comment passes an **automatic filter before it goes live**: simple **regex rules** plus a **Python text-analysis function**, against hate speech and suspicious links. |

### Posts and articles

They are one model with a `kind`, and they share comments, sharing and moderation.

- **Post:** short, like a social post. Text, an optional image or video, and embedded cards. It appears in the blog stream and the feed.
- **Article:** long-form, with a title, cover image, headings and a reading time.

## 3. What others do (research, 2026-12-13)

- **Pianote / Drumeo (Musora):** staff and freelance experts write free lessons that end in calls to action and cross-promote sister brands ([Pianote writers](https://www.pianote.com/blog/pianote-freelance-writers/), [The Note](https://www.pianote.com/blog/musicianship/)).
- **Superprof:** a large blog by category, including a section for tutors ([Superprof blog](https://www.superprof.com/blog/)).
- **Google's guidance:** content written for people, accurate bylines, AI use only if helpful ([helpful content](https://developers.google.com/search/docs/fundamentals/creating-helpful-content), [AI content](https://developers.google.com/search/blog/2023/02/google-search-and-ai-content)).
- **SEO practice:** `Article` structured data with author, internal links, updating older posts ([HubSpot](https://blog.hubspot.com/marketing/blog-search-engine-optimization)).

## 4. How it works

**A teacher or admin writes:**
1. In Dashboard → My posts → New post / New article, they write with a toolbar and a live preview.
2. They insert a Library recording, one of their courses or an event with a button.
3. **Publish:** the filter checks the text (section 6).
   - If it passes, the post is live at once.
   - If the filter holds it, the author sees why. They can change the text, or leave it for an admin to release.
4. Every saved version is kept, so an admin can see what changed and when.

**A student comments:**
1. Under the post they write a comment, or reply to a comment. Replies go one level deep, as on most social platforms.
2. The filter checks the comment before it appears.
3. The post's author, and the person replied to, get a notification, by e-mail if they want.
4. Anyone signed in can **report** a comment. A comment with 3 reports is hidden until an admin looks at it.

**An admin moderates** in Admin → Blog:
- the list of posts and articles, the content held by the filter, and reported comments;
- **remove** a post, an article or a comment, with a reason, or **release** a held one;
- the author is told, and the action goes into the admin change log;
- a removed item disappears from the site, and the record is kept for the log;
- repeat offenders can be blocked from commenting.

**Sharing:**
- Each post has a stable link `mymusic.coach/blog/<slug>`, plus a short `/b/<id>` like the Library's `/l/` links.
- The page carries **Open Graph** and **Twitter card** metadata (title, description, image, author). Facebook, WhatsApp, LinkedIn, X, Telegram and Slack then show a proper preview card.
- A **share button** uses the phone's native share sheet (Web Share API), which offers TikTok, Instagram, WhatsApp and every other installed app. On desktop it offers Facebook, X, LinkedIn, WhatsApp, e-mail and "copy link".
- **TikTok and Instagram do not turn links in posts into previews.** A link goes in the bio, a comment, a story link or a direct message. For those platforms each post also gets a **ready-made image in 9:16 and 1:1** (title, author, brand). The teacher downloads it and posts it with the link.

## 5. Pages

- **`/blog`:** the stream of posts and articles, filtered by kind, category, instrument or style, and author.
- **`/blog/[slug]`:** the post or article, the author box, comments, related posts, a closing call to action, and the share button.
- **`/blog/author/[id]`:** everything by one author. Teacher profiles list their posts too.
- **SEO:** `/blog/rss.xml`, `Article` JSON-LD, and **`sitemap.xml` and `robots.txt` for the whole site**. Neither exists today. The sitemap also covers courses, teachers, events and public Library items.

## 6. The filter (regex + Python text analysis)

Every post, article and comment passes two stages before it is visible. The result is one of:
- **ALLOW:** published.
- **HOLD:** saved but hidden until an admin releases it. The writer sees "waiting for a check".
- **BLOCK:** refused, with the reason shown to the writer (for example "This link is not allowed").

### Stage 1: regex rules (in the API, instant)

- **Normalising first:**
  - lower case and Unicode NFKC;
  - invisible characters removed;
  - look-alike letters and leetspeak folded (`h4te` → `hate`);
  - repeated letters collapsed.

  Simple tricks then do not slip past the rules.
- **Word and phrase lists** per language (English, German, French, Italian to start):
  - kept as regexes that admins can edit in Admin → Blog → Filter rules;
  - each rule is marked HOLD or BLOCK;
  - every change goes into the admin change log.
- **Link rules:**
  - only `https` links;
  - **always allowed:** our own domain and an **allowlist** (YouTube, Vimeo, SoundCloud, Spotify, Bandcamp, Wikipedia, IMSLP, Gallica, archive.org);
  - **blocked:** link shorteners, raw IP addresses, punycode look-alike domains, executables and archives, and an admin-editable denylist;
  - **held:** any other domain, more than 3 links in one comment, and links from accounts younger than 24 hours.
- **Spam signals:**
  - the same text posted repeatedly;
  - more than 5 comments a minute;
  - text entirely in capital letters.

### Stage 2: Python text analysis (a small internal service)

- **Service:** a **Python 3.12** service called `moderation` (FastAPI): one container in the cluster, internal only, with no public route. The API sends it the normalised text and gets scores back.
- **Model:** an **open-source toxicity classifier running on our own CPU**. No text leaves our servers and there is no per-use fee.
  - It scores toxicity, insults, threats, identity attacks (hate speech) and obscenity.
  - Two candidates are tested in slice 3 on our own sample set in English, German, French and Italian, and the better one is chosen:
    - **Detoxify `multilingual`** (Apache-2.0). Proven, but its multilingual training data has no German.
    - **The TextDetox XLM-RoBERTa classifier.** It includes German; its licence must be checked before use.
  - Expect roughly 50–150 ms per comment on the CPU and about 1.5 GB of memory.
- **Decided in slice 3 (2026-12-13, details in `apps/moderation/eval/README.md`):**
  - **TextDetox XLM-R large v2** at a pinned revision.
    - On our 81-text sample set it caught 34 of 41 harmful texts with no false alarms; Detoxify caught 23, and only 1 of 10 German ones.
    - It gives one toxicity score, not categories.
  - **The model only holds, from a score of 0.8** (adjustable in Admin → Blog → Filter rules). It never refuses. Refusals stay with the reviewable word rules, which also keeps us within the model licence (no fully automated adverse decisions, see `apps/moderation/NOTICE.md`).
  - **The model misses veiled threats** ("I know where you teach…", "break your hands"). These became stage 1 rules: held, or refused for calls to hurt someone.
  - **Long articles are scored in passages**, and the worst passage counts.
  - **The service runs in production only.** Development and tests run the word rules alone. The image is pinned to the git tree hash of `apps/moderation`.
- **Extra checks in Python:**
  - language detection (`langdetect`), so the right word lists and thresholds apply;
  - link analysis: follow redirects to the final domain in a sandbox (the API itself never does), then apply the link rules to that domain.
- **Thresholds** (adjustable in the admin):
  - identity attack or threat above 0.9 → BLOCK;
  - any category above 0.6 → HOLD;
  - otherwise ALLOW.
- **If the service is down:** regex only, and every comment containing a link is HOLD. Nothing goes live unchecked.
- **Data use:** none of our users' texts is used to train anything.
- **Records:** every decision is stored with the post or comment (stage, rule or scores). An admin sees why something was held, and false alarms can be tuned.

### Tests

- **Regex rules:** unit tests with fixtures in each language, including the tricks (leetspeak, look-alikes) and the link cases.
- **Python service:** `pytest` with a fixed set of acceptable and unacceptable examples, checking that the thresholds lead to the expected decision.
- **API:** database tests for the flow (allow, hold, block, release, remove) and for permissions (students cannot create posts; only admins remove other people's content).

## 7. Technology

Everything apart from the moderation service uses what the site already runs on.

| Part | Technology |
|---|---|
| Storage | **PostgreSQL** via Prisma. Models: `BlogPost` (`kind`: POST or ARTICLE), `BlogRevision` (append-only), `BlogComment` (`parentId` for replies; `status`: VISIBLE, HELD or REMOVED), `BlogCommentReport`, `ModerationDecision` and `ModerationRule`. Idempotent SQL in `deploy/database/identity/`. |
| API | The existing **GraphQL API**. Roles come from Keycloak: TEACHER and ADMIN write, every signed-in user comments, ADMIN moderates. Every moderation action goes to the admin change log. |
| Pages | **Next.js 15**, rendered on the server with `generateMetadata` (Open Graph, Twitter card, canonical URL), as `/library/[id]` is today. Pages refresh when their content changes. |
| Text | **Markdown**, rendered on the server with unified/remark (`remark-gfm`, `rehype-sanitize`); raw HTML is never rendered. Short codes such as `[[library:…]]`, `[[course:…]]`, `[[teacher:…]]`, `[[event:…]]` and `[[youtube:…]]` become live cards. YouTube embeds use youtube-nocookie.com. |
| Editor | Markdown with a toolbar and preview (CodeMirror 6) for posts and articles. Comments use a plain text box with links and line breaks. |
| Images | The existing signed upload into our Garage S3 store. Alt text is required. |
| Share images | `opengraph-image.tsx` (Next.js `ImageResponse`) makes the 1200×630 previews. The same renderer makes the 1080×1920 and 1080×1080 images for TikTok and Instagram. |
| Filter | Stage 1 in the API (TypeScript). Stage 2 in the new **`moderation` Python service**: FastAPI with the chosen classifier and langdetect, its own Dockerfile and image, a deployment in the `mymusic-coach` namespace, a NetworkPolicy so only the API can reach it, and pytest in CI. |
| Notifications | The existing mail outbox and notification settings: new comment, reply, held item, removed item. |
| Measuring | Server-side counters for views, shares and call-to-action clicks. No cookies and no third-party analytics. |

## 8. Legal and privacy (updated with the feature, see CLAUDE.md)

- **Terms of use:**
  - posts and comments are content you upload;
  - the rules of conduct apply;
  - content is filtered automatically, and admins can remove it;
  - authors are responsible for what they publish.
- **Privacy policy:**
  - comments are public, shown with the author's display name;
  - texts are checked automatically by our own filter on our own servers, and nothing is sent to an outside AI;
  - moderation decisions are kept.

## 9. Slices

1. **Posts, articles and pages.** About 3–4 days.
   - The model, and the editor for teachers and admins.
   - `/blog`, `/blog/[slug]` and the author pages.
   - Open Graph and Twitter cards, the share button, JSON-LD and RSS.
   - Site-wide `sitemap.xml` and `robots.txt`.
   - The regex filter (stage 1).
   - The placeholder page is removed.
2. **Comments and moderation.** About 2–3 days.
   - Comments, replies and reports.
   - Admin → Blog moderation and filter rules.
   - Notifications.
   - The updates to the terms of use and privacy policy.
3. **Python moderation service.** About 2 days.
   - Test the classifier candidates and choose one.
   - FastAPI service, deployment, NetworkPolicy, pytest in CI.
   - Wire it in as stage 2, with the fallback.
4. **Embeds and social images.** About 1–2 days.
   - Library, course, teacher and event cards.
   - 9:16 and 1:1 share images.
5. **Reach.** About 1 day.
   - Posts in the weekly digest and the feed.
   - Measuring.

## 10. Launch content

Eight starting pieces by admins and invited teachers:
- a daily practice routine;
- learning as an adult;
- choosing a teacher;
- a Library find from the Great 78 Project;
- storing old cassettes and records, and when to digitise;
- practising with a metronome;
- a guide for parents;
- a teacher interview.
