import { expect, test, type Page } from '@playwright/test';
import { signInAs } from './fixtures/auth';

// Teachers' own recordings (docs/plans/teacher-recordings.md):
// slice 1 - private by default (no rights grant), the recording space with
// its bar, a size check before anything is uploaded;
// slice 2 - publishing with the copyright check and admin approval, and
// deleting your own recordings (asked twice, 30 days to restore).

const GB = 1_000_000_000;
const track = { label: 'Take 1', durationSeconds: 200, restored: null };
const own = { canDeleteRecording: true, canRequestRelease: false, deleteAfter: null, releaseRequest: null };
const RECORDINGS = [
  { ...own, canRequestRelease: true, id: 'r-private', title: 'Etude in C', creator: 'Czerny', performers: 'Anna, piano', date: '2026', description: null, instruments: [], musicStyles: [], skillLevels: [], license: 'Private recording - all rights with the uploader', rightsHolder: null, rightsGrantedAt: null, isPublicDomainWork: false, ingestedAt: '2026-12-10T10:00:00Z', visibility: 'PRIVATE', storageBytes: 1_200_000_000, uploadedBy: { id: 't1', name: 'Anna' }, files: [track] },
  { ...own, id: 'r-public', title: 'Nocturne', creator: 'Chopin', performers: 'Anna, piano', date: '2025', description: null, instruments: [], musicStyles: [], skillLevels: [], license: 'Public Domain', rightsHolder: null, rightsGrantedAt: '2025-06-01T10:00:00Z', isPublicDomainWork: true, ingestedAt: '2025-06-01T10:00:00Z', visibility: 'PUBLIC', storageBytes: 0, uploadedBy: { id: 't1', name: 'Anna' }, files: [track] },
  { ...own, id: 'r-pending', title: 'Prelude', creator: 'Bach', performers: 'Anna, piano', date: '2026', description: null, instruments: [], musicStyles: [], skillLevels: [], license: 'Private recording - all rights with the uploader', rightsHolder: null, rightsGrantedAt: null, isPublicDomainWork: false, ingestedAt: '2026-12-11T10:00:00Z', visibility: 'RELEASE_PENDING', storageBytes: 300_000_000, uploadedBy: { id: 't1', name: 'Anna' }, files: [track], releaseRequest: { id: 'q1', status: 'PENDING', reason: null, createdAt: '2026-12-11T10:00:00Z', decidedAt: null } },
  { ...own, canRequestRelease: true, id: 'r-rejected', title: 'Caruso, Celeste Aida', creator: 'Verdi', performers: 'Caruso', date: '1912', description: null, instruments: [], musicStyles: [], skillLevels: [], license: 'Private recording - all rights with the uploader', rightsHolder: null, rightsGrantedAt: null, isPublicDomainWork: false, ingestedAt: '2026-12-09T10:00:00Z', visibility: 'PRIVATE', storageBytes: 5_000_000, uploadedBy: { id: 't1', name: 'Anna' }, files: [track], releaseRequest: { id: 'q0', status: 'REJECTED', reason: 'The label shows 1932, not 1912.', createdAt: '2026-12-09T10:00:00Z', decidedAt: '2026-12-10T10:00:00Z' } },
];
const RULES = { latestPublishedYear: 1925, latestComposerDeathYear: 1955, rightsGrant: 'I confirm that I made this recording myself or that every rights holder has authorised me to publish it…' };
const DELETED = [{ id: 'r-old', title: 'Old take', creator: 'Czerny', visibility: 'PRIVATE', deleteAfter: '2027-01-12T10:00:00Z', storageBytes: 100 }];

async function mockApi(page: Page, storage: Record<string, unknown>, sent: any[]) {
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'MyLibraryRecordings' ? { myLibraryRecordings: RECORDINGS, recordingReleaseRules: RULES, storageConfigured: true, myRecordingStorage: storage }
        : op === 'RecordingReleaseRules' ? { recordingReleaseRules: RULES }
          : op === 'MyDeletedRecordings' ? { myDeletedRecordings: DELETED }
            : op === 'DeleteMyRecording' ? { deleteMyRecording: { id: body.variables.id, deleteAfter: '2027-01-12T10:00:00Z' } }
              : op === 'RestoreMyRecording' ? { restoreMyRecording: { id: body.variables.id, deleteAfter: null } }
                : op === 'RequestRecordingRelease' ? { requestRecordingRelease: { ...RECORDINGS[0], visibility: 'RELEASE_PENDING', canRequestRelease: false } }
                  : op === 'WithdrawRecordingRelease' ? { withdrawRecordingRelease: { ...RECORDINGS[2], visibility: 'PRIVATE' } }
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
  await expect(page.getByRole('radio', { name: /Publish in the Library/ })).toBeChecked();
  await expect(page.getByTestId('recording-upload')).toContainText('An admin checks it');
  await expect(page.getByRole('radio', { name: /My own recording/ })).toBeChecked();
  await expect(page.getByTestId('recording-rights')).toContainText('I confirm that I made this recording');
  await expect(page.getByRole('button', { name: 'Upload and ask to publish' })).toBeVisible();
});

test('a historic recording is checked against the copyright rule as you type', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, storage(1_200_000_000), []);
  await page.goto('/dashboard/teacher/recordings');
  await page.getByRole('radio', { name: /Publish in the Library/ }).check();
  await page.getByRole('radio', { name: /A historic recording/ }).check();
  const form = page.getByTestId('recording-upload');
  await expect(form.getByTestId('release-problem')).toHaveText('Give the year the recording was first published.');
  await form.getByLabel('Year first published *').fill('1958');
  await expect(form.getByTestId('release-problem')).toContainText('after 1925 are still protected');
  await expect(page.getByRole('button', { name: 'Upload and ask to publish' })).toBeDisabled();
  await form.getByLabel('Year first published *').fill('1912');
  await form.getByLabel('Composer 1', { exact: true }).fill('Verdi');
  await form.getByLabel('Year composer 1 died').fill('1901');
  await expect(form.getByTestId('release-problem')).toHaveCount(0);
  await expect(form.getByTestId('recording-rights')).toBeVisible();
  await form.getByRole('button', { name: 'Another composer' }).click();
  await form.getByLabel('Composer 2', { exact: true }).fill('Stravinsky');
  await form.getByLabel('Year composer 2 died').fill('1971');
  await expect(form.getByTestId('release-problem')).toContainText('Stravinsky (died 1971) is still protected');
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

test('deleting asks twice, then shows when the recording goes for good', async ({ page, context }) => {
  const sent: any[] = [];
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, storage(1_200_000_000), sent);
  await page.goto('/dashboard/teacher/recordings');
  const list = page.getByTestId('recording-list');
  const privateRow = list.getByRole('listitem').filter({ hasText: 'Etude in C' });
  await expect(privateRow.getByTestId('recording-visibility-badge')).toHaveText('Private');
  await expect(privateRow).toContainText('1.2 GB');
  await privateRow.getByRole('button', { name: 'Delete Etude in C' }).click();
  const dialog = page.getByTestId('delete-recording-dialog');
  await expect(dialog).toHaveAttribute('data-step', '1');
  await expect(dialog).toContainText('will be deleted for good on');
  await expect(dialog).toContainText('you can restore it');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog).toHaveAttribute('data-step', '2');
  await expect(dialog).toContainText("can't be recovered");
  // Nothing is sent before the second confirmation.
  expect(sent.some((body) => body?.operationName === 'DeleteMyRecording')).toBe(false);
  await page.getByRole('button', { name: 'Yes, delete it' }).click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'DeleteMyRecording')?.variables).toEqual({ id: 'r-private' });
  await expect(page.getByTestId('deleted-note')).toContainText('“Etude in C” will be deleted for good on');
});

test('"Keep it" cancels; a published recording only leaves the account', async ({ page, context }) => {
  const sent: any[] = [];
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, storage(1_200_000_000), sent);
  await page.goto('/dashboard/teacher/recordings');
  const publicRow = page.getByTestId('recording-list').getByRole('listitem').filter({ hasText: 'Nocturne' });
  await publicRow.getByRole('button', { name: 'Delete Nocturne' }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove from your account' });
  await expect(dialog).toContainText('It stays there');
  await dialog.getByRole('button', { name: 'Keep it' }).click();
  await expect(dialog).toHaveCount(0);
  await publicRow.getByRole('button', { name: 'Delete Nocturne' }).click();
  await dialog.getByRole('button', { name: 'Remove from my account' }).click();
  await dialog.getByRole('button', { name: 'Yes, delete it' }).click();
  await expect(page.getByTestId('deleted-note')).toContainText('it stays in the Library');
  expect(sent.filter((body) => body?.operationName === 'DeleteMyRecording').map((body) => body.variables.id)).toEqual(['r-public']);
});

test('deleted recordings can be restored until their date', async ({ page, context }) => {
  const sent: any[] = [];
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, storage(1_200_000_000), sent);
  await page.goto('/dashboard/teacher/recordings');
  const deleted = page.getByTestId('deleted-recordings');
  await expect(deleted).toContainText('Old take');
  await expect(deleted).toContainText('Deleted for good on');
  await deleted.getByRole('button', { name: 'Restore' }).click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'RestoreMyRecording')?.variables).toEqual({ id: 'r-old' });
});

test('publishing a private recording: the request, the pending state and a refusal', async ({ page, context }) => {
  const sent: any[] = [];
  await signInAs(context, { roles: ['TEACHER'] });
  await mockApi(page, storage(1_200_000_000), sent);
  await page.goto('/dashboard/teacher/recordings');
  const list = page.getByTestId('recording-list');
  await expect(list.getByRole('listitem').filter({ hasText: 'Prelude' }).getByTestId('release-status')).toContainText('Waiting for an admin');
  await expect(list.getByRole('listitem').filter({ hasText: 'Caruso' }).getByTestId('release-status')).toContainText('The label shows 1932, not 1912.');
  await list.getByRole('listitem').filter({ hasText: 'Prelude' }).getByRole('button', { name: 'Withdraw' }).click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'WithdrawRecordingRelease')?.variables).toEqual({ itemId: 'r-pending' });

  await list.getByRole('listitem').filter({ hasText: 'Etude in C' }).getByRole('button', { name: 'Publish' }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish in the Library' });
  await expect(dialog).toContainText('an admin checks it first');
  await dialog.getByLabel('Rights holder *').fill('Anna Muster');
  await dialog.getByRole('button', { name: 'Ask to publish' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Please confirm the rights grant.');
  await dialog.getByRole('checkbox', { name: /grant MyMusic.Coach these rights/ }).check();
  await dialog.getByRole('button', { name: 'Ask to publish' }).click();
  await expect(dialog).toHaveCount(0);
  expect(sent.find((body) => body?.operationName === 'RequestRecordingRelease').variables).toEqual({
    itemId: 'r-private',
    input: { basis: 'OWN', firstPublishedYear: null, composers: [], copyright: 'PROTECTED', rightsHolder: 'Anna Muster', rightsConfirmed: true },
  });
});

test('the publish and delete dialogs fit a phone', async ({ page, context }) => {
  await signInAs(context, { roles: ['TEACHER'] });
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, storage(1_200_000_000), []);
  await page.goto('/dashboard/teacher/recordings');
  const row = page.getByTestId('recording-list').getByRole('listitem').filter({ hasText: 'Etude in C' });
  await row.getByRole('button', { name: 'Publish' }).click();
  await page.getByRole('radio', { name: /A historic recording/ }).check();
  const dialog = page.getByRole('dialog', { name: 'Publish in the Library' });
  const box = (await dialog.locator('form').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  for (const field of ['Composer 1', 'Year composer 1 died']) {
    const input = (await dialog.getByLabel(field, { exact: true }).boundingBox())!;
    expect(input.x + input.width).toBeLessThanOrEqual(390);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await row.getByRole('button', { name: 'Delete Etude in C' }).click();
  await expect(page.getByRole('button', { name: 'Keep it' })).toBeInViewport();
});

test('admins approve requests to publish, or reject them with a reason', async ({ page, context }) => {
  const sent: any[] = [];
  await signInAs(context, { roles: ['ADMIN'] });
  const request = (id: string, title: string, extra: Record<string, unknown>) => ({
    id, status: 'PENDING', copyright: 'PROTECTED', rightsHolder: 'Anna Muster', reason: null, createdAt: '2026-12-12T10:00:00Z', decidedAt: null,
    basis: 'OWN', firstPublishedYear: null, composers: [],
    requester: { id: 'u1', name: 'Anna Muster', email: 'anna@example.test', role: 'TEACHER' },
    item: { id: `item-${id}`, title, creator: 'Bach', performers: 'Anna, piano', date: '2026', fromOrder: null },
    ...extra,
  });
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    const data: Record<string, unknown> =
      op === 'AdminRecordingReleaseRequests' ? { adminRecordingReleaseRequests: [
        request('q1', 'Prelude', {}),
        request('q2', 'Celeste Aida', { basis: 'HISTORIC', firstPublishedYear: 1912, copyright: 'PUBLIC_DOMAIN', rightsHolder: null, composers: [{ name: 'Verdi', deathYear: 1901, traditional: false }], item: { id: 'item-q2', title: 'Celeste Aida', creator: 'Verdi', performers: 'Caruso', date: '1912', fromOrder: { number: 'MMC-D-2026-0001' } } }),
      ] }
        : op === 'DecideRecordingRelease' ? { decideRecordingRelease: { id: body.variables.id, status: body.variables.approve ? 'APPROVED' : 'REJECTED', reason: body.variables.reason, decidedAt: '2026-12-13T10:00:00Z' } }
          : op === 'AdminRecordingStorage' ? { adminRecordingStorage: [] }
            : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
  await page.goto('/admin?tab=library');
  const card = page.getByTestId('admin-release-requests');
  const prelude = card.getByTestId('admin-release-request').filter({ hasText: 'Prelude' });
  const aida = card.getByTestId('admin-release-request').filter({ hasText: 'Celeste Aida' });
  await expect(prelude).toContainText('Own recording');
  await expect(prelude).toContainText('Copyright kept by Anna Muster');
  await expect(aida).toContainText('Historic recording, first published 1912; music by Verdi (died 1901).');
  await expect(aida).toContainText('digitised in MMC-D-2026-0001');
  await prelude.getByRole('button', { name: 'Approve' }).click();
  await expect.poll(() => sent.find((body) => body?.operationName === 'DecideRecordingRelease')?.variables).toEqual({ id: 'q1', approve: true, reason: null });
  await aida.getByRole('button', { name: 'Reject…' }).click();
  await expect(aida.getByRole('button', { name: 'Reject', exact: true })).toBeDisabled();
  await aida.getByLabel('Reason (the owner reads it)').fill('The label shows 1932.');
  await aida.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect.poll(() => sent.filter((body) => body?.operationName === 'DecideRecordingRelease').map((body) => body.variables))
    .toContainEqual({ id: 'q2', approve: false, reason: 'The label shows 1932.' });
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
