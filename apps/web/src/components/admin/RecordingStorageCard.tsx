'use client';

import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { HardDrive } from 'lucide-react';
import { formatBytes, GB } from '@/lib/bytes';

// Admin → Library use: everyone's recording space (private and pending
// uploads; published ones don't count), and extra space for one teacher
// with a note (audited). Teachers get the free space of AdminSetting
// recordings.storage.teacherFreeGb (5 GB); admins have no limit.

const STORAGE = gql`
  query AdminRecordingStorage {
    adminRecordingStorage { userId displayName email role usedBytes privateRecordings limitBytes bonusBytes bonusNote plan planActive planBytes overQuotaSince }
  }
`;
const SET_BONUS = gql`
  mutation SetRecordingStorageBonus($userId: ID!, $gigabytes: Float!, $note: String) {
    setRecordingStorageBonus(userId: $userId, gigabytes: $gigabytes, note: $note) { userId bonusBytes bonusNote limitBytes }
  }
`;

type Account = {
  userId: string;
  displayName: string;
  email: string | null;
  role: string;
  usedBytes: number;
  privateRecordings: number;
  limitBytes: number | null;
  bonusBytes: number;
  bonusNote: string | null;
  plan: string | null;
  planActive: boolean;
  planBytes: number;
  overQuotaSince: string | null;
};

function BonusForm({ account, onSaved }: { account: Account; onSaved(): void }) {
  const [gigabytes, setGigabytes] = useState(String(account.bonusBytes / GB));
  const [note, setNote] = useState(account.bonusNote ?? '');
  const [message, setMessage] = useState('');
  const [save, { loading }] = useMutation(SET_BONUS);
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        setMessage('');
        try {
          await save({ variables: { userId: account.userId, gigabytes: Number(gigabytes), note: note.trim() || null } });
          setMessage('Saved.');
          onSaved();
        } catch (error) {
          setMessage(error instanceof Error ? error.message : 'Not saved.');
        }
      }}
    >
      <label className="text-xs text-gray-600">
        Extra GB
        <input type="number" min={0} step="any" value={gigabytes} onChange={(event) => setGigabytes(event.target.value)} className="input mt-1 w-24 py-1" aria-label={`Extra space for ${account.displayName} in GB`} />
      </label>
      <label className="min-w-[10rem] flex-1 text-xs text-gray-600">
        Note
        <input maxLength={300} value={note} onChange={(event) => setNote(event.target.value)} className="input mt-1 w-full py-1" placeholder="Why (e.g. pilot teacher)" />
      </label>
      <button type="submit" className="btn-secondary py-1.5 text-sm" disabled={loading || gigabytes === ''}>Save</button>
      {message && <span className="text-xs text-gray-600" role="status">{message}</span>}
    </form>
  );
}

export function RecordingStorageCard() {
  const { data, error, refetch } = useQuery(STORAGE, { fetchPolicy: 'cache-and-network' });
  const accounts: Account[] = data?.adminRecordingStorage ?? [];
  const [open, setOpen] = useState<string | null>(null);
  const total = accounts.reduce((sum, account) => sum + account.usedBytes, 0);
  return (
    <div className="card overflow-hidden p-0" data-testid="admin-recording-storage">
      <div className="flex flex-wrap items-baseline gap-2 border-b border-gray-100 p-4">
        <h3 className="flex flex-1 items-center gap-2 font-semibold"><HardDrive className="h-4 w-4 text-gray-500" /> Recording space</h3>
        <span className="text-sm text-gray-600">{formatBytes(total)} in private recordings</span>
      </div>
      <p className="px-4 pt-3 text-xs text-gray-500">
        Private and pending uploads count; published ones and digitised records don&rsquo;t. Teachers get 5 GB free plus any storage plan they buy (setting
        <code className="mx-1">recordings.storage.teacherFreeGb</code>); admins have no limit.
      </p>
      {error && <p className="p-4 text-sm text-red-700">{error.message}</p>}
      {data && accounts.length === 0 && <p className="p-4 text-sm text-gray-500">Nobody keeps private recordings yet.</p>}
      <ul className="divide-y divide-gray-100">
        {accounts.map((account) => {
          const share = account.limitBytes ? Math.min(1, account.usedBytes / account.limitBytes) : 0;
          return (
            <li key={account.userId} className="space-y-2 p-4" data-testid="admin-recording-storage-row">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0 flex-1 truncate font-medium text-gray-900">
                  {account.displayName}
                  {account.email && account.email !== account.displayName && <span className="ml-1 text-xs font-normal text-gray-500">{account.email}</span>}
                </span>
                <span className="text-sm tabular-nums text-gray-700">
                  {account.limitBytes === null ? `${formatBytes(account.usedBytes)} · no limit` : `${formatBytes(account.usedBytes)} of ${formatBytes(account.limitBytes)}`}
                </span>
                <span className="text-xs text-gray-500">{account.privateRecordings} private</span>
                {account.planActive && <span className="rounded-full bg-primary-50 px-2 py-0.5 text-xs text-primary-800">Plan +{formatBytes(account.planBytes)}</span>}
                {account.overQuotaSince && (
                  <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs text-red-800">Grace since {new Date(account.overQuotaSince).toLocaleDateString('en-GB')}</span>
                )}
                {account.role === 'TEACHER' && (
                  <button type="button" onClick={() => setOpen(open === account.userId ? null : account.userId)} className="text-sm text-primary-700 hover:underline" aria-expanded={open === account.userId}>
                    {account.bonusBytes > 0 ? `+${formatBytes(account.bonusBytes)} extra` : 'Give extra space'}
                  </button>
                )}
              </div>
              {account.limitBytes !== null && account.limitBytes > 0 && (
                <div className="h-1.5 overflow-hidden rounded-full bg-gray-100">
                  <div className={`h-full rounded-full ${share >= 0.9 ? 'bg-red-600' : share >= 0.75 ? 'bg-amber-500' : 'bg-primary-600'}`} style={{ width: `${share * 100}%` }} />
                </div>
              )}
              {account.bonusNote && open !== account.userId && <p className="text-xs text-gray-500">Extra space: {account.bonusNote}</p>}
              {open === account.userId && <BonusForm account={account} onSaved={() => void refetch()} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
