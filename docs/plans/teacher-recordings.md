# Plan: teachers' own recordings - private or published, with storage plans

Status: draft for review (2026-12-13).

## What the user asked for
- **Who:** teachers and admins upload their own recordings.
- **Private or published:** for each recording they decide whether to keep it private or publish it in the Library.
- **Copyright:** publishing goes through the copyright check that is already planned (digitisation plan, "Copyright rule for public release").
- **Storage:** 5 GB free for teachers, unlimited for admins.
- **Extra space for teachers:** 20 GB, 50 GB, 100 GB or 200 GB for CHF 5, 10, 15 or 20 a month.

## What exists today
| Piece | Where | State |
|---|---|---|
| Teacher and admin upload | `lib/libraryRecordings.ts`, `/dashboard/teacher/recordings` | Live, but every upload goes straight to the public Library, belongs to mymusic.coach (`RIGHTS_GRANT`), and only admins may delete it. |
| Private Library items | `LibraryItem.visibility` PUBLIC/PRIVATE/RELEASE_PENDING, `lib/libraryVisibility.ts`, signed media links, `/library?view=mine` | Live (digitisation slice 1). |
| Copyright rule for release | `lib/digitisationRights.ts` (own recording, or old enough with composers dead 71+ years) | Live as pure code, with no UI. |
| Request release, then admin approves | Digitisation slice 6 | **Not built yet** - only the RELEASE_PENDING value exists. |
| File sizes | `LibraryMediaObject.size` (bytes; content-addressed, so the same file is stored once) | Live. |
| Monthly Stripe subscriptions | `lib/membership.ts` (Plus) | Live, reusable. |
| Storage | Garage, 900 GiB volume; the disk has 655 GB free | Enough for about 130 teachers who fill 5 GB. Paid plans grow it further (see "Capacity"). |

## How it will work

### 1. Upload private by default
- **Choice at upload:** the upload form asks "Keep private" (default) or "Publish in the Library".
- **Private recordings:**
  - only the owner (and admins) can see and play them;
  - they need no rights grant, only the usual upload terms: the uploader keeps all rights, and we only store and process the files;
  - **the owner may delete them**, which is new: today only admins can delete uploads.
- **Publish** (at upload or later from "My recordings") runs the copyright check (§3). Published recordings follow today's rules: the `RIGHTS_GRANT` to mymusic.coach, keep-copyright or public domain, and only admins delete them.
- **Existing uploads** stay public; nothing changes for them.

### 2. Storage quota
- **Usage:** the bytes of the files someone uploaded, counted per recording, in their **private and pending** recordings.
  - Restored versions (noise reduction) and thumbnails don't count; we create those.
  - A file uploaded twice by the same person counts once. Files are stored once anyway.
- **Published recordings don't count** (open question 2): they become Library content, which we host.
- **Limits:**
  - teacher: 5 GB free, plus the plan they buy;
  - admin: no limit;
  - students: cannot upload (unchanged).
- **Checked before the upload starts,** using the size the browser reports, and again on the server after the upload. An upload that would exceed the limit is refused with a clear message: "You have 0.4 GB left. Delete private recordings, publish some, or get more space."
- **Display:** "My recordings" shows a bar ("3.2 GB of 5 GB used"), with a list of the largest recordings.
- **Admin:** an override per teacher (a bonus in GB, with a note) and an overview of total usage per teacher.
- Units are decimal: 1 GB = 1,000,000,000 bytes, as storage providers count.

### 3. Publishing and the copyright check
This builds digitisation slice 6 once, for both digitised items and teacher uploads.
- **"Publish" asks for:**
  - **whose recording it is:** "My own recording (I hold the rights to the performance and the composition, or the music is traditional or public domain)", or "Historic recording" with the year first published and the composer;
  - **the rights grant:** tick `RIGHTS_GRANT`, then choose keep-copyright or public domain.
- **Rule:** `digitisationRights.ts`. If it fails, the button explains why ("Recordings first published after 1925 can only be published by their rights holders").
- **Admin approval:** the recording becomes RELEASE_PENDING and appears in a new Admin → Library → "Release requests" list with Approve or Reject plus a reason. The owner gets an e-mail either way.
  - While pending, it keeps counting towards the quota.
  - Approved means PUBLIC: it is no longer counted, Library work links are made, and it can be used in teaching under today's rules.
- **Admins publish their own recordings directly,** with the same check but no approval step.
- **Unpublishing** is not possible for the owner: the rights grant is permanent. Admins can hide or delete, as today.

### 4. Storage plans (Stripe, monthly)
| Plan | Extra space | Total for a teacher | Price |
|---|---|---|---|
| Free | - | 5 GB | - |
| Storage 20 | +20 GB | 25 GB | CHF 5 / month |
| Storage 50 | +50 GB | 55 GB | CHF 10 / month |
| Storage 100 | +100 GB | 105 GB | CHF 15 / month |
| Storage 200 | +200 GB | 205 GB | CHF 20 / month |
*(Assumes the space is extra on top of the 5 GB; open question 1.)*

- **Checkout:** Stripe Checkout in subscription mode, as for Plus (`lib/membership.ts`). A new `StorageSubscription` row holds the user, the plan, the Stripe subscription id, the status and the current period end.
- **Changing plan:** prorated by Stripe, through the Stripe customer portal ("Manage plan") or our own upgrade buttons.
- **Prices are admin settings,** like the Plus offer: Admin → Settings → Storage plans, with the space and CHF price per plan.
- **Ending a plan or a failed payment:**
  - Nothing is deleted.
  - If usage is above the limit, new uploads are blocked, and private recordings can still be played, downloaded, deleted or published.
  - Reminder e-mails go out after 0, 30 and 60 days.
  - After **90 days** over the limit, the newest private recordings beyond the limit are deleted, after a final notice 14 days before (open question 3).
- **Currency:** CHF only at first, the same as Plus (open question 4).
- **Taxes:** prices include VAT if any applies, as for Plus; this needs the same tax advice as Plus.

### 5. Using private recordings
- The owner can play and download them, and see their details.
- Private recordings can be attached to the teacher's **own lessons and courses**, where enrolled students play them through signed links (open question 5). They don't appear in the Library, in search or to other teachers.

## Data model (migration 071)
- **`LibraryItem.uploadedById`**, already there for uploads; it is the owner for quota purposes.
- **`LibraryItem.releaseRequest` fields:**
  - basis (OWN / HISTORIC);
  - first-published year;
  - composer death years or traditional;
  - requested, decided and reason fields.

  These are shared with digitisation.
- **`StorageSubscription`:** userId (unique), plan, stripeSubscriptionId, status, currentPeriodEnd, overQuotaSince, timestamps.
- **`UserStorageBonus`:** userId, bytes, note, set by.
- **AdminSettings:** `storage.freeBytes.TEACHER` (5 GB), `storage.plans` (JSON: id, bytes, CHF).
- **Usage** is computed in SQL from the media of the user's non-public items, counting each file once. It is cached per request.

## Capacity
- **Today:** the Garage volume is 900 GiB; the disk has 655 GB free.
- **Admin overview:** the total space promised (sum of all limits), the space actually used, and the disk's free space.
- **Warnings:** an e-mail to admins when used space passes 70% of the disk; paid plans stop being offered when the space promised would pass 150% of the disk.
- **Before the first paid plan is sold:** an off-site backup of private recordings. People pay to keep them, so a single copy is not enough. This is the same prerequisite as in the digitisation plan.

## Legal
Terms and privacy are updated and versioned on deploy:
- **Terms:**
  - private uploads (the owner keeps all rights; we only store them);
  - the quota and storage plans (price, monthly billing, cancellation at any time with effect at the end of the period);
  - what happens over the limit (blocked uploads, the 90-day deletion with notice);
  - publishing (rights grant, copyright rules, admin approval, no unpublishing);
  - that we do not check private recordings for copyright, which remains the uploader's responsibility.
- **Privacy:** private recordings and their storage; Stripe for the plans.

## Slices
1. **Private uploads, delete, and the quota (5 GB / unlimited)**, with the usage bar and admin overrides. No payments yet.
2. **Publish:** the copyright check, release requests, admin approval and e-mails. This also completes digitisation slice 6.
3. **Storage plans:** Stripe subscriptions, plan management, the over-limit rules and reminder e-mails, and the admin settings for plans and prices.
4. **Private recordings in the teacher's own lessons and courses,** if wanted (open question 5).
5. **Capacity overview and warnings,** and the off-site backup check, before the plans go on sale.

Every slice gets API, database and browser tests, and the legal update where functions change.

## Open questions for the user
1. **Extra or total?** Is "20 GB for CHF 5" extra space on top of the free 5 GB (25 GB in total), or 20 GB in total? The plan assumes extra.
2. **Do published recordings count** towards the teacher's space? The plan says no, because they become Library content.
3. **Over the limit after a plan ends:** delete the newest private recordings beyond the limit after 90 days, with notice? Or keep them indefinitely with uploads blocked? Keeping them costs disk space we are not paid for.
4. **Currency:** CHF only, or local currencies (EUR, USD, GBP) like the digitisation service?
5. **Private recordings in teaching:** should teachers be able to use their private recordings in their own lessons and courses, playable by their students but not in the Library?
