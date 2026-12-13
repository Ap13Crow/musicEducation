import { expect, test, type Page } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// Teachers' own recordings, slice 1 (docs/plans/teacher-recordings.md):
// private by default (no rights grant), the recording space with its bar,
// a size check before anything is uploaded, and deleting private ones.

const GB = 1_000_000_000;
const track = { label: 'Take 1', durationSeconds: 200, restored: null };
const RECORDINGS = [
  { id: 'r-private', title: 'Etude in C', creator: 'Czerny', performers: 'Anna, piano', date: '2026', description: null, instruments: [], musicStyles: [], skillLevels: [], license: 'Private recording - all rights with the uploader', rightsHolder: null, rightsGrantedAt: null, isPublicDomainWork: false, canDeleteRecording: true, ingestedAt: '2026-12-10T10:00:00Z', visibility: 'PRIVATE', storageBytes: 1_200_000_000, uploadedBy: { id: 't1', name: 'Anna' }, files: [track] },
  { id: 'r-public', title: 'Nocturne', creator: 'Chopin', performers: 'Anna, piano', date: '2025', description: null, instruments: [], musicStyles: [], skillLevels: [], license: 'Public Domain', rightsHolder: null, rightsGrantedAt: '2025-06-01T10:00:00Z', isPublicDomainWork: true, canDeleteRecording: false, ingestedAt: '2025-06-01T10:00:00Z', visibility: 'PUBLIC', storageBytes: 0, uploadedBy: { id: 't1', name: 'Anna' }, files: [track] },
];

async function mockApi(page: Page, storage: Record<string, unknown>, sent: any[]) {
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'MyLibraryRecordings' ? { myLibraryRecordings: RECORDINGS, libraryRecordingRightsGrant: 'I confirm that I made this recording…', storageConfigured: true, myRecordingStorage: storage }
        : op === 'DeleteLibraryRecording' ? { deleteLibraryRecording: true }
          : op === 'RequestRecordingUpload' ? { requestUploadUrl: { uploadUrl: '/upload-test', fileUrl: '/api/files/x' } }
            : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}

const storage = (usedBytes: number, limitBytes: number | null = 5 * GB) => ({
  usedBytes, limitBytes, freeBytes: limitBytes ?? 0, bonusBytes: 0, largest: [{ id: 'r-private', title: 'Etude in C', bytes: 1_200_000_000 }],
});

test('uploads are private by default; publishing asks for the rights grant', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, storage(3_200_000_000), []);
  await page.goto('/dashboard/teacher/recordings');
  await expect(page.getByTestId('recording-space-used')).toHaveText('3.2 GB of 5 GB used');
  await expect(page.getByRole('progressbar', { name: 'Recording space used' })).toHaveAttribute('aria-valuenow', '64');
  await expect(page.getByRole('radio', { name: /Keep private/ })).toBeChecked();
  await expect(page.getByTestId('recording-rights')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Upload privately' })).toBeVisible();
  await page.getByRole('radio', { name: /Publish in the Library/ }).check();
  await expect(page.getByTestId('recording-rights')).toContainText('I confirm that I made this recording');
  await expect(page.getByRole('button', { name: 'Upload to the Library' })).toBeVisible();
});

test('a private upload that would not fit is stopped before anything is sent', async ({ page, context }) => {
  const sent: any[] = [];
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, storage(4_990_000_000), sent);
  await page.goto('/dashboard/teacher/recordings');
  await page.locator('input[type="file"]').setInputFiles({ name: 'take.mp3', mimeType: 'audio/mpeg', buffer: Buffer.alloc(12_000_000) });
  const form = page.getByTestId('recording-upload');
  await form.getByLabel('Title of the work *').fill('Etude');
  await form.getByLabel('Composer *').fill('Czerny');
  await form.getByLabel('Performers *').fill('Anna, piano');
  await page.getByRole('button', { name: 'Upload privately' }).click();
  await expect(form).toContainText('These files need 12 MB, but only 10 MB is left.');
  expect(sent.some((body) => body?.operationName === 'RequestRecordingUpload')).toBe(false);
});

test('a full space says so', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, storage(5 * GB), []);
  await page.goto('/dashboard/teacher/recordings');
  await expect(page.getByTestId('recording-space')).toContainText('Your space is full.');
});

test('private recordings show their size and can be deleted; published ones cannot', async ({ page, context }) => {
  const sent: any[] = [];
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, storage(1_200_000_000), sent);
  await page.goto('/dashboard/teacher/recordings');
  const list = page.getByTestId('recording-list');
  const privateRow = list.getByRole('listitem').filter({ hasText: 'Etude in C' });
  const publicRow = list.getByRole('listitem').filter({ hasText: 'Nocturne' });
  await expect(privateRow.getByTestId('recording-visibility-badge')).toHaveText('Private');
  await expect(privateRow).toContainText('1.2 GB');
  await expect(publicRow.getByTestId('recording-visibility-badge')).toHaveText('Public');
  await expect(publicRow.getByRole('button', { name: /Delete/ })).toHaveCount(0);
  page.once('dialog', (dialog) => {
    expect(dialog.message()).toContain('Its files are removed and the space is freed');
    void dialog.accept();
  });
  await privateRow.getByRole('button', { name: 'Delete Etude in C' }).click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'DeleteLibraryRecording')?.variables).toEqual({ id: 'r-private' });
});

test('admins have no limit', async ({ page, context }) => {
  await signInAs(context, { roles: ['ADMIN'] });
  await mockApi(page, storage(42 * GB, null), []);
  await page.goto('/dashboard/teacher/recordings');
  await expect(page.getByTestId('recording-space-used')).toHaveText('42 GB used · no limit');
  await expect(page.getByRole('progressbar')).toHaveCount(0);
});

test('the page fits a phone', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, storage(3_200_000_000), []);
  await page.goto('/dashboard/teacher/recordings');
  await expect(page.getByTestId('recording-visibility')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('admins see everyone’s space and give extra space', async ({ page, context }) => {
  const sent: any[] = [];
  await signInAs(context, { roles: ['ADMIN'] });
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'AdminRecordingStorage' ? { adminRecordingStorage: [
        { userId: 'u1', displayName: 'Anna Muster', email: 'anna@example.test', role: 'TEACHER', usedBytes: 4_600_000_000, privateRecordings: 12, limitBytes: 5 * GB, bonusBytes: 0, bonusNote: null },
        { userId: 'u2', displayName: 'Team', email: 'team@example.test', role: 'ADMIN', usedBytes: 2 * GB, privateRecordings: 3, limitBytes: null, bonusBytes: 0, bonusNote: null },
      ] }
        : op === 'SetRecordingStorageBonus' ? { setRecordingStorageBonus: { userId: 'u1', bonusBytes: 10 * GB, bonusNote: 'Pilot', limitBytes: 15 * GB } }
          : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
  await page.goto('/admin?tab=library');
  const card = page.getByTestId('admin-recording-storage');
  await expect(card).toContainText('6.6 GB in private recordings');
  const anna = card.getByTestId('admin-recording-storage-row').filter({ hasText: 'Anna Muster' });
  await expect(anna).toContainText('4.6 GB of 5 GB');
  await expect(card.getByTestId('admin-recording-storage-row').filter({ hasText: 'Team' })).toContainText('2 GB · no limit');
  await anna.getByRole('button', { name: 'Give extra space' }).click();
  await anna.getByLabel('Extra space for Anna Muster in GB').fill('10');
  await anna.getByPlaceholder('Why (e.g. pilot teacher)').fill('Pilot');
  await anna.getByRole('button', { name: 'Save' }).click();
  await expect(anna.getByRole('status')).toHaveText('Saved.');
  expect(sent.find((body) => body?.operationName === 'SetRecordingStorageBonus').variables).toEqual({ userId: 'u1', gigabytes: 10, note: 'Pilot' });
});
