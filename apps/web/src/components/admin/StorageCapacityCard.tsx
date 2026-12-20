'use client';

import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { HardDrive, ShieldCheck, TriangleAlert } from 'lucide-react';

// Admin → Library use: capacity of the recording store (teacher recordings,
// step 5) - the disk, the space promised to teachers against it, what is
// stored, and the off-site backup check that storage plans need before they
// go on sale (API: lib/storageCapacity.ts).

const FIELDS = `
  disk { totalBytes freeBytes usedBytes usedRatio }
  teachers freeBytesPerTeacher bonusBytes activePlans planBytes adminBytes promisedBytes promisedRatio recordingsBytes
  plansPaused backupCurrent warnings onSaleBlockers
  backup { checkedAt location restoredFile note }
`;
const CAPACITY = gql`query RecordingStorageCapacity { recordingStorageCapacity { ${FIELDS} } }`;
const RECORD_BACKUP = gql`
  mutation RecordStorageBackupCheck($location: String!, $restoredFile: String!, $note: String) {
    recordStorageBackupCheck(location: $location, restoredFile: $restoredFile, note: $note) { ${FIELDS} }
  }
`;

const gb = (bytes: number) => `${(bytes / 1e9).toLocaleString('en', { maximumFractionDigits: bytes < 10e9 ? 2 : 0 })} GB`;
const percent = (ratio: number | null | undefined) => (ratio == null ? '–' : `${Math.round(ratio * 100)}%`);

function Bar({ ratio, warnAt, label }: { ratio: number; warnAt: number; label: string }) {
  const width = Math.min(100, Math.max(0, ratio * 100));
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-gray-100" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ratio * 100)}>
      <div className={`h-full rounded-full ${ratio >= warnAt ? 'bg-amber-500' : 'bg-primary-500'}`} style={{ width: `${width}%` }} />
    </div>
  );
}

export function StorageCapacityCard() {
  const { data, error } = useQuery(CAPACITY, { fetchPolicy: 'cache-and-network' });
  // The capacity has no id: write the answer into the query ourselves.
  const [record, { loading: saving }] = useMutation(RECORD_BACKUP, {
    update(cache, { data: result }) {
      if (result?.recordStorageBackupCheck) cache.writeQuery({ query: CAPACITY, data: { recordingStorageCapacity: result.recordStorageBackupCheck } });
    },
  });
  const [form, setForm] = useState<{ location: string; restoredFile: string; note: string } | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const capacity = data?.recordingStorageCapacity;

  async function onRecord(event: React.FormEvent) {
    event.preventDefault();
    if (!form) return;
    setMessage(null);
    try {
      await record({ variables: { location: form.location, restoredFile: form.restoredFile, note: form.note || null } });
      setForm(null);
      setMessage({ ok: true, text: 'Backup check recorded.' });
    } catch (failure) {
      setMessage({ ok: false, text: failure instanceof Error ? failure.message : 'Not saved.' });
    }
  }

  return (
    <div className="card overflow-hidden p-0" data-testid="admin-storage-capacity">
      <div className="flex flex-wrap items-baseline gap-2 border-b border-gray-100 p-4">
        <h3 className="flex flex-1 items-center gap-2 font-semibold"><HardDrive className="h-4 w-4 text-gray-500" /> Recording storage capacity</h3>
        {capacity?.plansPaused && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">New plans paused</span>}
      </div>
      {error && <p className="p-4 text-sm text-red-700">{error.message}</p>}
      {capacity && (
        <div className="space-y-4 p-4 text-sm">
          {capacity.warnings.length > 0 && (
            <ul className="space-y-1" data-testid="capacity-warnings">
              {capacity.warnings.map((warning: string) => (
                <li key={warning} className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-amber-900"><TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" /> {warning}</li>
              ))}
            </ul>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <p className="font-medium text-gray-800">Disk</p>
              {capacity.disk ? (
                <>
                  <Bar ratio={capacity.disk.usedRatio} warnAt={0.7} label="Disk used" />
                  <p className="text-gray-600" data-testid="capacity-disk">
                    {gb(capacity.disk.usedBytes)} of {gb(capacity.disk.totalBytes)} used ({percent(capacity.disk.usedRatio)}), {gb(capacity.disk.freeBytes)} free. Staff are e-mailed from 70%.
                  </p>
                </>
              ) : (
                <p className="text-gray-500">Unknown - Garage&rsquo;s metrics cannot be read.</p>
              )}
            </div>
            <div className="space-y-1.5">
              <p className="font-medium text-gray-800">Space promised</p>
              {capacity.promisedRatio != null && <Bar ratio={capacity.promisedRatio / 1.5} warnAt={1} label="Space promised, against the 150% limit" />}
              <p className="text-gray-600" data-testid="capacity-promised">
                {gb(capacity.promisedBytes)} ({percent(capacity.promisedRatio)} of the disk; new plans pause above 150%): {capacity.teachers} teacher{capacity.teachers === 1 ? '' : 's'} × {gb(capacity.freeBytesPerTeacher)} free
                {capacity.bonusBytes > 0 ? `, ${gb(capacity.bonusBytes)} extra` : ''}, {capacity.activePlans} plan{capacity.activePlans === 1 ? '' : 's'} ({gb(capacity.planBytes)}), admins {gb(capacity.adminBytes)}.
              </p>
              <p className="text-gray-600">Private recordings stored: {gb(capacity.recordingsBytes)}.</p>
            </div>
          </div>

          <div className="space-y-2 border-t border-gray-100 pt-4" data-testid="capacity-backup">
            <p className="flex items-center gap-2 font-medium text-gray-800">
              <ShieldCheck className={`h-4 w-4 ${capacity.backupCurrent ? 'text-green-600' : 'text-gray-400'}`} /> Off-site backup of private recordings
            </p>
            {capacity.backup ? (
              <p className="text-gray-600">
                Last verified {new Date(capacity.backup.checkedAt).toLocaleDateString()} - {capacity.backup.location}; restored as the test: {capacity.backup.restoredFile}.
                {capacity.backup.note ? ` ${capacity.backup.note}` : ''}
                {!capacity.backupCurrent && ' This check is too old - verify the backup again.'}
              </p>
            ) : (
              <p className="text-gray-600">Not verified yet. People pay to keep these recordings, so one copy is not enough: plans go on sale only after a verified off-site backup (with a test restore), and the check must be repeated at least every 35 days.</p>
            )}
            {capacity.onSaleBlockers.length > 0 && (
              <p className="text-xs text-gray-500" data-testid="capacity-blockers">Before plans go on sale: {capacity.onSaleBlockers.join(' ')}</p>
            )}
            {form ? (
              <form onSubmit={onRecord} className="grid gap-2 sm:grid-cols-2">
                <input value={form.location} onChange={(event) => setForm({ ...form, location: event.target.value })} className="input" placeholder="Where (provider, bucket or host)" aria-label="Backup location" required maxLength={300} />
                <input value={form.restoredFile} onChange={(event) => setForm({ ...form, restoredFile: event.target.value })} className="input" placeholder="File restored as the test" aria-label="Restored file" required maxLength={300} />
                <input value={form.note} onChange={(event) => setForm({ ...form, note: event.target.value })} className="input sm:col-span-2" placeholder="Note (optional): how, size, schedule" aria-label="Backup note" maxLength={1000} />
                <div className="flex gap-2 sm:col-span-2">
                  <button type="submit" disabled={saving} className="btn-primary">{saving ? 'Saving…' : 'Record the check'}</button>
                  <button type="button" onClick={() => setForm(null)} className="btn-secondary">Cancel</button>
                </div>
              </form>
            ) : (
              <button type="button" onClick={() => setForm({ location: capacity.backup?.location ?? '', restoredFile: '', note: '' })} className="btn-secondary">
                I verified the backup today
              </button>
            )}
            {message && <p className={`text-xs ${message.ok ? 'text-green-700' : 'text-red-700'}`} role="status">{message.text}</p>}
          </div>
        </div>
      )}
    </div>
  );
}
