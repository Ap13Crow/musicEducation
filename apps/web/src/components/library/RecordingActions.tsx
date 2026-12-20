'use client';

import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { Globe2, Plus, RotateCcw, Trash2, X } from 'lucide-react';

// A person's own recordings (teacher uploads and digitised records alike -
// API lib/recordingRelease.ts and lib/recordingDeletion.ts):
//  - ReleaseFields / ReleaseDialog: ask to publish a private recording in
//    the Library: whose recording it is (the copyright rule, checked here as
//    you type and again on the server), the copyright choice and the grant.
//    An admin approves it; admins publish their own directly.
//  - ReleaseStatus: waiting for approval (withdraw), or why it was refused.
//  - DeleteRecordingDialog: deleting asks twice. The recording can be
//    restored for 30 days; then a private one is deleted for good and a
//    published one leaves the account but stays in the Library.
//  - DeletedRecordings: the recordings waiting to be deleted, with Restore.

export const RELEASE_RULES = gql`
  query RecordingReleaseRules { recordingReleaseRules { latestPublishedYear latestComposerDeathYear rightsGrant } }
`;
export const OWN_RECORDING_FIELDS = `
  canDeleteRecording canRequestRelease deleteAfter lessonUseCount
  releaseRequest { id status reason createdAt decidedAt }
`;
const REQUEST_RELEASE = gql`
  mutation RequestRecordingRelease($itemId: ID!, $input: RecordingReleaseInput!) {
    requestRecordingRelease(itemId: $itemId, input: $input) { id visibility ${OWN_RECORDING_FIELDS} }
  }
`;
const WITHDRAW_RELEASE = gql`
  mutation WithdrawRecordingRelease($itemId: ID!) {
    withdrawRecordingRelease(itemId: $itemId) { id visibility ${OWN_RECORDING_FIELDS} }
  }
`;
const DELETE_MINE = gql`
  mutation DeleteMyRecording($id: ID!) { deleteMyRecording(id: $id) { id deleteAfter } }
`;
const RESTORE_MINE = gql`
  mutation RestoreMyRecording($id: ID!) { restoreMyRecording(id: $id) { id deleteAfter } }
`;
export const MY_DELETED = gql`
  query MyDeletedRecordings { myDeletedRecordings { id title creator visibility deleteAfter storageBytes } }
`;

export type ReleaseRules = { latestPublishedYear: number; latestComposerDeathYear: number; rightsGrant: string };
type Composer = { name: string; deathYear: string; traditional: boolean };
export type ReleaseState = {
  basis: 'OWN' | 'HISTORIC';
  year: string;
  composers: Composer[];
  copyright: 'PROTECTED' | 'PUBLIC_DOMAIN';
  rightsHolder: string;
  confirmed: boolean;
};

export const emptyRelease = (composer = ''): ReleaseState => ({
  basis: 'OWN',
  year: '',
  composers: [{ name: composer, deathYear: '', traditional: false }],
  copyright: 'PROTECTED',
  rightsHolder: '',
  confirmed: false,
});

export const formatDay = (value: string | Date) =>
  new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

// The copyright rule as the server applies it (lib/digitisationRights.ts):
// null when the recording may be published, else the reason it may not.
export function releaseProblem(rules: ReleaseRules | undefined, state: ReleaseState): string | null {
  if (state.basis === 'OWN' || !rules) return null;
  const year = Number(state.year);
  if (!state.year.trim() || !Number.isInteger(year)) return 'Give the year the recording was first published.';
  if (year > rules.latestPublishedYear) {
    return `Recordings first published after ${rules.latestPublishedYear} are still protected: only their rights holders can publish them.`;
  }
  const composers = state.composers.filter((composer) => composer.name.trim() || composer.traditional);
  if (composers.length === 0) return 'Name the composer, or mark the music as traditional.';
  for (const composer of composers) {
    if (composer.traditional) continue;
    const died = Number(composer.deathYear);
    if (!composer.deathYear.trim() || !Number.isInteger(died)) return `Give the year ${composer.name.trim()} died, or mark the music as traditional.`;
    if (died > rules.latestComposerDeathYear) {
      return `The music of ${composer.name.trim()} (died ${died}) is still protected: composers must have died in ${rules.latestComposerDeathYear} or earlier.`;
    }
  }
  return null;
}

export function releaseInput(state: ReleaseState) {
  return {
    basis: state.basis,
    firstPublishedYear: state.basis === 'HISTORIC' && state.year.trim() ? Number(state.year) : null,
    composers: state.basis === 'HISTORIC'
      ? state.composers
        .filter((composer) => composer.name.trim() || composer.traditional)
        .map((composer) => ({ name: composer.name.trim(), deathYear: composer.deathYear.trim() ? Number(composer.deathYear) : null, traditional: composer.traditional }))
      : [],
    copyright: state.copyright,
    rightsHolder: state.copyright === 'PROTECTED' ? state.rightsHolder.trim() : null,
    rightsConfirmed: state.confirmed,
  };
}

const optionClass = (active: boolean) =>
  `flex cursor-pointer gap-3 rounded-xl border p-3 text-sm ${active ? 'border-primary-500 bg-primary-50/60 ring-1 ring-primary-500' : 'border-gray-200 hover:border-primary-300'}`;

export function ReleaseFields({ rules, state, onChange }: { rules?: ReleaseRules; state: ReleaseState; onChange(next: ReleaseState): void }) {
  const set = (patch: Partial<ReleaseState>) => onChange({ ...state, ...patch });
  const setComposer = (index: number, patch: Partial<Composer>) =>
    set({ composers: state.composers.map((composer, position) => (position === index ? { ...composer, ...patch } : composer)) });
  const problem = releaseProblem(rules, state);
  return (
    <div className="space-y-4" data-testid="release-fields">
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-semibold text-gray-800">Whose recording is it?</legend>
        <label className={optionClass(state.basis === 'OWN')}>
          <input type="radio" name="release-basis" checked={state.basis === 'OWN'} onChange={() => set({ basis: 'OWN' })} className="mt-1" />
          <span>
            <span className="font-medium text-gray-900">My own recording</span>
            <span className="block text-gray-600">
              I hold the rights to the performance and to the music - or the music is traditional or in the public domain.
            </span>
          </span>
        </label>
        <label className={optionClass(state.basis === 'HISTORIC')}>
          <input type="radio" name="release-basis" checked={state.basis === 'HISTORIC'} onChange={() => set({ basis: 'HISTORIC' })} className="mt-1" />
          <span>
            <span className="font-medium text-gray-900">A historic recording</span>
            <span className="block text-gray-600">
              {rules
                ? `First published in ${rules.latestPublishedYear} or earlier, of music whose composers died in ${rules.latestComposerDeathYear} or earlier.`
                : 'A recording and music old enough to be free of copyright.'}
            </span>
          </span>
        </label>
      </fieldset>

      {state.basis === 'HISTORIC' && (
        <div className="space-y-3 rounded-xl border border-gray-200 p-4" data-testid="release-historic">
          <label className="block text-sm font-medium text-gray-700">
            Year first published *
            <input inputMode="numeric" maxLength={4} className="input mt-1 w-32" placeholder="e.g. 1912" value={state.year} onChange={(event) => set({ year: event.target.value.replace(/\D/g, '') })} />
          </label>
          <div className="space-y-2">
            <p className="text-sm font-medium text-gray-700">Composers *</p>
            {state.composers.map((composer, index) => (
              <div key={index} className="grid grid-cols-[minmax(0,1fr)_6.5rem] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_6.5rem_auto_auto]">
                <input aria-label={`Composer ${index + 1}`} className="input" placeholder="Name" value={composer.name} disabled={composer.traditional && !composer.name} onChange={(event) => setComposer(index, { name: event.target.value })} />
                <input aria-label={`Year composer ${index + 1} died`} inputMode="numeric" maxLength={4} className="input" placeholder="Died" value={composer.deathYear} disabled={composer.traditional} onChange={(event) => setComposer(index, { deathYear: event.target.value.replace(/\D/g, '') })} />
                <label className="flex items-center gap-1.5 text-sm text-gray-700">
                  <input type="checkbox" checked={composer.traditional} onChange={(event) => setComposer(index, { traditional: event.target.checked })} /> Traditional
                </label>
                {state.composers.length > 1 && (
                  <button type="button" aria-label={`Remove composer ${index + 1}`} onClick={() => set({ composers: state.composers.filter((_, position) => position !== index) })} className="inline-flex h-10 w-10 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100">
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
            ))}
            {state.composers.length < 12 && (
              <button type="button" onClick={() => set({ composers: [...state.composers, { name: '', deathYear: '', traditional: false }] })} className="inline-flex items-center gap-1 text-sm font-medium text-primary-700 hover:underline">
                <Plus className="h-4 w-4" /> Another composer
              </button>
            )}
          </div>
        </div>
      )}

      {problem && <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900" data-testid="release-problem">{problem}</p>}

      {!problem && (
        <fieldset className="space-y-3 rounded-xl border border-gray-200 p-4" data-testid="recording-rights">
          <legend className="px-1 text-sm font-semibold text-gray-800">Copyright and rights</legend>
          <label className="flex gap-3 text-sm">
            <input type="radio" name="release-copyright" checked={state.copyright === 'PROTECTED'} onChange={() => set({ copyright: 'PROTECTED' })} className="mt-1" />
            <span>
              <span className="font-medium text-gray-900">Keep the copyright</span>
              <span className="block text-gray-600">
                Other teachers can listen to it and recommend its link, but only you (and MyMusic.Coach) may use it in courses and events.
              </span>
            </span>
          </label>
          <label className="flex gap-3 text-sm">
            <input type="radio" name="release-copyright" checked={state.copyright === 'PUBLIC_DOMAIN'} onChange={() => set({ copyright: 'PUBLIC_DOMAIN' })} className="mt-1" />
            <span>
              <span className="font-medium text-gray-900">Public domain</span>
              <span className="block text-gray-600">Every teacher may also use it in their own courses and events.</span>
            </span>
          </label>
          <div className="space-y-3 border-t border-gray-100 pt-3">
            {state.copyright === 'PROTECTED' && (
              <label className="block text-sm font-medium text-gray-700">
                Rights holder *
                <input required maxLength={200} className="input mt-1 w-full" placeholder="Your name, ensemble or label" value={state.rightsHolder} onChange={(event) => set({ rightsHolder: event.target.value })} />
              </label>
            )}
            {rules && <p className="rounded-lg bg-gray-50 p-3 text-sm leading-relaxed text-gray-700" data-testid="rights-grant">{rules.rightsGrant}</p>}
            <label className="flex gap-3 text-sm font-medium text-gray-900">
              <input type="checkbox" checked={state.confirmed} onChange={(event) => set({ confirmed: event.target.checked })} className="mt-0.5" />
              I confirm this and grant MyMusic.Coach these rights.
            </label>
          </div>
        </fieldset>
      )}
    </div>
  );
}

// Why the form can't be sent yet, or null.
export function releaseFormError(rules: ReleaseRules | undefined, state: ReleaseState): string | null {
  const problem = releaseProblem(rules, state);
  if (problem) return problem;
  if (state.copyright === 'PROTECTED' && !state.rightsHolder.trim()) return 'Please fill in the rights holder.';
  if (!state.confirmed) return 'Please confirm the rights grant.';
  return null;
}

function Dialog({ label, children, onClose }: { label: string; children: React.ReactNode; onClose(): void }) {
  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/40 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label={label}>
      <div className="flex max-h-[90vh] w-full flex-col rounded-t-2xl bg-white shadow-2xl sm:max-w-xl sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-gray-100 p-4">
          <h2 className="text-lg font-semibold">{label}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="inline-flex h-10 w-10 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100">
            <X className="h-5 w-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ReleaseDialog({ item, isAdmin, onClose, onDone }: { item: { id: string; title: string; creator?: string | null }; isAdmin: boolean; onClose(): void; onDone?(): void }) {
  const { data } = useQuery(RELEASE_RULES);
  const rules: ReleaseRules | undefined = data?.recordingReleaseRules;
  const [state, setState] = useState<ReleaseState>(() => emptyRelease(item.creator ?? ''));
  const [error, setError] = useState('');
  const [request, { loading }] = useMutation(REQUEST_RELEASE);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const problem = releaseFormError(rules, state);
    if (problem) return setError(problem);
    setError('');
    try {
      await request({ variables: { itemId: item.id, input: releaseInput(state) } });
      onDone?.();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work - please try again.');
    }
  }

  return (
    <Dialog label="Publish in the Library" onClose={onClose}>
      <form onSubmit={submit} className="flex min-h-0 flex-col">
        <div className="space-y-4 overflow-y-auto p-4">
          <p className="text-sm text-gray-600">
            <span className="font-medium text-gray-900">{item.title}</span> -{' '}
            {isAdmin
              ? 'it goes public as soon as you send this.'
              : 'an admin checks it first. Until then it stays private, and you get an e-mail with the decision.'}
          </p>
          <ReleaseFields rules={rules} state={state} onChange={setState} />
          {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-gray-100 p-4">
          <button type="button" onClick={onClose} className="btn-secondary">Cancel</button>
          <button type="submit" className="btn-primary" disabled={loading || Boolean(releaseProblem(rules, state))}>
            <Globe2 className="mr-1.5 h-4 w-4" /> {loading ? 'Sending…' : isAdmin ? 'Publish' : 'Ask to publish'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// Waiting for approval (with Withdraw), or the admin's reason for a refusal.
export function ReleaseStatus({ item, onChanged }: { item: { id: string; visibility: string; releaseRequest?: { status: string; reason?: string | null; decidedAt?: string | null } | null }; onChanged?(): void }) {
  const [withdraw, { loading }] = useMutation(WITHDRAW_RELEASE);
  const request = item.releaseRequest;
  if (item.visibility === 'RELEASE_PENDING') {
    return (
      <p className="flex flex-wrap items-center gap-2 text-xs text-amber-800" data-testid="release-status">
        Waiting for an admin to approve publishing.
        <button type="button" disabled={loading} onClick={async () => { await withdraw({ variables: { itemId: item.id } }); onChanged?.(); }} className="font-medium text-primary-700 underline">
          Withdraw
        </button>
      </p>
    );
  }
  if (item.visibility === 'PRIVATE' && request?.status === 'REJECTED') {
    return (
      <p className="text-xs text-red-700" data-testid="release-status">
        Not published{request.decidedAt ? ` (${formatDay(request.decidedAt)})` : ''}: {request.reason}
      </p>
    );
  }
  return null;
}

// Asks twice: what happens, then a last "Yes, delete it".
export function DeleteRecordingDialog({ item, onClose, onDone }: { item: { id: string; title: string; visibility: string; lessonUseCount?: number | null }; onClose(): void; onDone?(deleteAfter: string): void }) {
  const [step, setStep] = useState<1 | 2>(1);
  const [error, setError] = useState('');
  const [remove, { loading }] = useMutation(DELETE_MINE);
  const published = item.visibility === 'PUBLIC';
  const until = formatDay(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000));

  async function confirm() {
    setError('');
    try {
      const { data } = await remove({ variables: { id: item.id } });
      onDone?.(data.deleteMyRecording.deleteAfter);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work - please try again.');
    }
  }

  return (
    <Dialog label={published ? 'Remove from your account' : 'Delete recording'} onClose={onClose}>
      <div className="space-y-3 p-4 text-sm text-gray-700" data-testid="delete-recording-dialog" data-step={step}>
        <p className="font-medium text-gray-900">{item.title}</p>
        {step === 1 ? (
          published ? (
            <>
              <p>This recording is published in the Library. It stays there - you granted MyMusic.Coach the rights to it - but it leaves your account and your list.</p>
              <p>You can change your mind until <strong>{until}</strong>.</p>
            </>
          ) : (
            <>
              <p>The recording and its audio files will be deleted for good on <strong>{until}</strong>.</p>
              <p>Until then it is under &ldquo;Deleted recordings&rdquo; and you can restore it. It keeps using your recording space until it is gone.</p>
              {(item.lessonUseCount ?? 0) > 0 && (
                <p className="rounded-lg bg-amber-50 p-3 text-amber-900" data-testid="delete-lesson-warning">
                  It is used in {item.lessonUseCount} lesson{item.lessonUseCount === 1 ? '' : 's'}: your students will see &ldquo;no longer available&rdquo; there from now on. Restoring it brings it back.
                </p>
              )}
            </>
          )
        ) : (
          <p className="rounded-lg bg-red-50 p-3 text-red-800">
            {published
              ? `Are you sure? After ${until} it can't be brought back into your account.`
              : `Are you sure? After ${until} the recording can't be recovered - not even by us.`}
          </p>
        )}
        {error && <p className="text-red-700" role="alert">{error}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t border-gray-100 p-4">
        <button type="button" onClick={onClose} className="btn-secondary">Keep it</button>
        {step === 1 ? (
          <button type="button" onClick={() => setStep(2)} className="inline-flex items-center justify-center rounded-lg bg-red-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-red-700">
            {published ? 'Remove from my account' : 'Delete'}
          </button>
        ) : (
          <button type="button" onClick={() => void confirm()} disabled={loading} className="inline-flex items-center justify-center rounded-lg bg-red-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50">
            <Trash2 className="mr-1.5 h-4 w-4" /> {loading ? 'Deleting…' : 'Yes, delete it'}
          </button>
        )}
      </div>
    </Dialog>
  );
}

export function DeletedRecordings({ onRestored }: { onRestored?(): void }) {
  const { data, refetch } = useQuery(MY_DELETED, { fetchPolicy: 'cache-and-network' });
  const [restore] = useMutation(RESTORE_MINE);
  const deleted: any[] = data?.myDeletedRecordings ?? [];
  if (deleted.length === 0) return null;
  return (
    <section className="card p-6" data-testid="deleted-recordings">
      <h2 className="text-lg font-semibold">Deleted recordings</h2>
      <p className="mt-1 text-sm text-gray-600">You can restore these until the date shown.</p>
      <ul className="mt-3 divide-y divide-gray-100">
        {deleted.map((recording) => (
          <li key={recording.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div className="min-w-0">
              <p className="font-medium text-gray-900">{recording.title}</p>
              <p className="text-xs text-gray-500">
                {recording.visibility === 'PUBLIC'
                  ? `Leaves your account on ${formatDay(recording.deleteAfter)} - stays in the Library`
                  : `Deleted for good on ${formatDay(recording.deleteAfter)}`}
              </p>
            </div>
            <button
              type="button"
              onClick={async () => { await restore({ variables: { id: recording.id } }); await refetch(); onRestored?.(); }}
              className="inline-flex h-10 items-center gap-1 rounded-lg px-3 text-sm font-medium text-primary-700 hover:bg-primary-50"
            >
              <RotateCcw className="h-4 w-4" /> Restore
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
