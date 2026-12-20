# Plan: teachers' own recordings - private or published, with storage plans

Status: decisions taken (2026-12-13) - see "Decisions" below.

## What the user asked for
- **Who:** teachers and admins upload their own recordings.
- **Private or published:** for each recording they decide whether to keep it private or publish it in the Library.
- **Copyright:** publishing goes through the copyright check that is already planned (digitisation plan, "Copyright rule for public release").
- **Storage:** 5 GB free for teachers, unlimited for admins.
- **Extra space for teachers:** 20 GB, 50 GB, 100 GB or 200 GB for CHF 5, 10, 15 or 20 a month.

## Decisions (2026-12-13)
1. **Paid space is on top of the free 5 GB:** 25, 55, 105 or 205 GB in total.
2. **Published recordings live in the Library** and don't count towards the teacher's space. Teachers use them in their courses as planned: the owner always can, and others can if the recording is public domain.
3. **When a plan ends,** the teacher downloads their private recordings as a .zip file to their computer. They have a **10-day grace period with 3 e-mail reminders**. After that, private recordings above the free 5 GB are deleted.
4. **CHF is the baseline price.** Each user sees and pays it converted into their own currency, rounded.
5. **Yes:** private recordings can be used in the teacher's own lessons and courses. Enrolled students play them there; they don't appear in the Library.
6. **Deleting your own recording (2026-12-13, during step 2):** every owner can delete their recordings (teacher uploads and digitised records), **confirmed twice**, with **30 days to restore** them. After 30 days a private recording is deleted for good, its files included. A **published** recording is only removed from the owner's account; it stays in the Library (the rights grant).
   - My choices, to confirm: a deleted private recording keeps using the space until it is gone (its files are still stored); the owner gets one e-mail with the date and a Restore link; the uploader's name is no longer shown on a published recording removed from their account.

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
- **Published recordings don't count** (decision 2): they are Library content.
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
- **Unpublishing** is not possible for the owner: the rights grant is permanent. They can remove it from their account (decision 6); it stays in the Library. Admins can hide or delete, as today.
- **Built (step 2):** `lib/digitisationRights.ts` (rule), `lib/recordingRelease.ts` (requests, approval, e-mails), `lib/recordingDeletion.ts` (30 days, hourly purge in the API), migration 072. Web: `components/library/RecordingActions.tsx` (publish form, two-step delete, Deleted recordings) on My recordings, the item page and Library > My recordings; Admin > Library use > Requests to publish. Rights grant version `2026-12-13.1`.

### 4. Storage plans (Stripe, monthly)
| Plan | Extra space | Total for a teacher | Price |
|---|---|---|---|
| Free | - | 5 GB | - |
| Storage 20 | +20 GB | 25 GB | CHF 5 / month |
| Storage 50 | +50 GB | 55 GB | CHF 10 / month |
| Storage 100 | +100 GB | 105 GB | CHF 15 / month |
| Storage 200 | +200 GB | 205 GB | CHF 20 / month |
*(The space is on top of the free 5 GB; decision 1.)*

- **Checkout:** Stripe Checkout in subscription mode, as for Plus (`lib/membership.ts`). A new `StorageSubscription` row holds the user, the plan, the Stripe subscription id, the status and the current period end.
- **Changing plan:** prorated by Stripe, through the Stripe customer portal ("Manage plan") or our own upgrade buttons.
- **Prices are admin settings,** like the Plus offer: Admin → Settings → Storage plans, with the space and CHF price per plan.
- **Ending a plan** (decision 3):
  - **When it is cancelled,** the plan runs until the end of the paid month. My recordings shows how much is above the free 5 GB and offers **"Download all as .zip"**, which reuses the ZIP builder from digitisation delivery and is streamed in the browser.
  - **When it ends while usage is above 5 GB:**
    - new uploads are blocked;
    - a **10-day grace period** starts, with **3 e-mail reminders** on day 0, day 5 and day 9, each with the download link and the amount above the limit;
    - during the grace period the teacher can also delete recordings, publish them, or buy a plan again, which ends the grace period.
  - **On day 10,** private recordings are deleted, newest first, until usage is back to 5 GB. A last e-mail lists what was deleted.
  - Recordings used in the teacher's courses are deleted only after the others. The course shows "Recording no longer available".
- **A failed payment** follows Stripe's retries. Once Stripe ends the subscription, the same 10-day grace period applies.
- **Currency** (decision 4):
  - **Rates:** CHF is the baseline. The price is converted at the European Central Bank reference rate (refreshed daily by the worker) into the user's currency: CHF, EUR, USD or GBP, as in the digitisation service.
  - **Rounding:** to a whole unit, for example CHF 5 → EUR 5, CHF 15 → USD 19.
  - **Billing:** Stripe charges in that currency. The amount is fixed when the subscription starts and changes only when the plan changes. Admins see the converted prices before they go on sale.
- **Taxes:** prices include VAT if any applies, as for Plus; this needs the same tax advice as Plus.

- **Built (step 3):** `lib/storagePlans.ts` (plans and CHF prices from AdminSettings `recordings.storage.plans` / `recordings.storage.plansOnSale`, ECB conversion rounded to a whole unit, Stripe Checkout subscription, prorated plan changes in the plan's currency, cancel/resume, sync like Plus), `lib/storageGrace.ts` (hourly in the API: e-mails on day 0/5/9, deletion on day 10 - recordings already deleted first, then newest first, lesson-referenced and pending ones last), `lib/recordingsZip.ts` (signed "Download all as .zip"), migration 073 (`StorageSubscription`). Web: `components/library/StoragePlans.tsx` on My recordings (teachers), grace banner and ZIP link in `RecordingSpace`, Admin → Library use → Storage plans (`StoragePlansCard`). Plans stay off sale until an admin switches them on (after step 5).

### 5. Using private recordings
- The owner can play and download them, and see their details.
- Private recordings can be attached to the teacher's **own lessons and courses**, where enrolled students play them through signed links (decision 5). They don't appear in the Library, in search or to other teachers.
- **Built (step 4):** `resolvers/lessonLibrary.ts` - a private item (PRIVATE or RELEASE_PENDING) goes into a lesson only when it is the course teacher's own and still in their account (not deleted, not removed); an admin cannot put a teacher's private recording into another teacher's course. Checked again on every read: the teacher, admins and students whose enrollment opens the course play it (signed media links from the usual `LibraryItem.files`); **free-preview lessons do not show it to visitors**; deleted/removed reads as "This recording is no longer available". The teacher's folders in a lesson include their private recordings for the same viewers. `LessonLibraryReference.lessonOnly`, `LibraryItem.canUseInTeaching` (owner only for private items, never on events), `LibraryItem.lessonUseCount` (shown in the delete dialog), `teachingRecordings(includePrivate: true)` for the lesson picker. Web: in-lesson player in `LessonLibraryList`, "Private - plays only for your enrolled students" in `LessonLibraryPicker`. No XP for private recordings (the Library's listening XP needs the Library page). Legal: PLATFORM_TERMS v9, PRIVACY_POLICY v8 (ops repo `legal/platform-terms-v9.md`, `legal/platform-privacy-v8.md`).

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
- **Today (measured 2026-12-20):** Garage's data disk (`/data`, data-vg, shared with other data on the node) is **421.6 GB, 361.5 GB free**; Garage itself stores 32 GB. The PersistentVolume's "900Gi" is only a label, and Garage's layout capacity (350 GB) does not limit writes. The earlier "900 GiB / 655 GB free" was wrong.
- **Admin overview:** the total space promised (sum of all limits), the space actually used, and the disk's free space.
- **Warnings:** an e-mail to admins when used space passes 70% of the disk; paid plans stop being offered when the space promised would pass 150% of the disk.
- **Before the first paid plan is sold:** an off-site backup of private recordings. People pay to keep them, so a single copy is not enough. This is the same prerequisite as in the digitisation plan.
- **Built (step 5):** `lib/storageCapacity.ts`. The disk comes from Garage's own metrics (`garage_local_disk_total/_avail{volume="data"}`, `GARAGE_METRICS_URL=http://garage:3903/metrics`; the Service and NetworkPolicy open port 3903 to the API only, which holds no admin token). Promised = every teacher's free space + bonuses + active plans + admins' own private use. Hourly: staff e-mail at 70% disk (again after 7 days while above) and when promised > 150% of the disk; above 150% new plans and upgrades are refused (downgrades never); an unknown disk never pauses. Plans can be put on sale only with an off-site backup check recorded by an admin (where, which file was test-restored) at most 35 days old (`recordStorageBackupCheck`, audited); the check must be repeated. Admin → Library use → Recording storage capacity. **No off-site backup exists yet** (the Postgres backup is local too): the target is the user's decision. **Planned (user, 2026-12-20; not needed yet):** a nightly job (rclone or restic) copies the Garage buckets, and the Postgres backups, to a bucket at an S3-compatible provider. Prefer Swiss/EU (Infomaniak, Exoscale, Hetzner); a US provider (AWS) needs a new privacy-policy version. Garage cannot replicate or tier to external S3 itself; the app speaks plain S3, so moving the recordings to a cloud provider later is a config change plus an rclone copy, with the disk check (Garage metrics) replaced by a cost or quota limit. Data disk grown 2026-12-20: /data 938 GB (Garage reports 1,007 GB).

## Legal
Terms and privacy are updated and versioned on deploy:
- **Terms:**
  - private uploads (the owner keeps all rights; we only store them);
  - the quota and storage plans (price, monthly billing, cancellation at any time with effect at the end of the period);
  - what happens over the limit when a plan ends (download as .zip, a 10-day grace period with 3 reminders, then deletion above the free 5 GB);
  - publishing (rights grant, copyright rules, admin approval, no unpublishing);
  - that we do not check private recordings for copyright, which remains the uploader's responsibility.
- **Privacy:** private recordings and their storage; Stripe for the plans.

## Slices
1. **Private uploads, delete, and the quota (5 GB / unlimited)**, with the usage bar and admin overrides. No payments yet.
2. **Publish:** the copyright check, release requests, admin approval and e-mails. This also completes digitisation slice 6.
3. **Storage plans:** Stripe subscriptions in the user's currency, plan management, the ZIP download, the grace period and reminder e-mails, and the admin settings for plans and prices.
4. **Private recordings in the teacher's own lessons and courses.**
5. **Capacity overview and warnings,** and the off-site backup check, before the plans go on sale.

Every slice gets API, database and browser tests, and the legal update where functions change.
