import { formatBytes } from '@/lib/bytes';
import { formatDay } from '@/components/library/RecordingActions';

export type RecordingVisibility = 'PRIVATE' | 'PUBLIC';

export type RecordingStorage = {
  usedBytes: number;
  limitBytes: number | null;
  freeBytes: number;
  bonusBytes: number;
  // Optional: Library > My recordings asks only for the fields above.
  planBytes?: number;
  zipUrl?: string | null;
  plan?: {
    plan: string;
    gigabytes: number;
    currency: string;
    amountCents: number;
    status: string;
    active: boolean;
    currentPeriodEnd: string;
    cancelAtPeriodEnd: boolean;
  } | null;
  grace?: { overQuotaSince: string; deleteOn: string; overBytes: number } | null;
  largest: Array<{ id: string; title: string; bytes: number }>;
};

// "3.2 GB of 5 GB used": private and pending recordings count, published
// ones don't (they are in the Library). Admins have no limit.
export function RecordingSpace({ storage, onDelete }: { storage: RecordingStorage; onDelete?: (id: string) => void }) {
  const { usedBytes, limitBytes } = storage;
  const share = limitBytes ? Math.min(1, usedBytes / limitBytes) : 0;
  const tone = limitBytes === null ? 'bg-primary-600' : share >= 0.9 ? 'bg-red-600' : share >= 0.75 ? 'bg-amber-500' : 'bg-primary-600';
  const left = limitBytes === null ? null : Math.max(0, limitBytes - usedBytes);
  return (
    <section className="card space-y-3 p-5" data-testid="recording-space" aria-labelledby="recording-space-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="recording-space-title" className="text-base font-semibold text-ink">Your recording space</h2>
        <p className="text-sm text-gray-700" data-testid="recording-space-used">
          {limitBytes === null
            ? `${formatBytes(usedBytes)} used · no limit`
            : `${formatBytes(usedBytes)} of ${formatBytes(limitBytes)} used`}
        </p>
      </div>
      {limitBytes !== null && (
        <div
          className="h-2.5 w-full overflow-hidden rounded-full bg-gray-100"
          role="progressbar"
          aria-label="Recording space used"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(share * 100)}
        >
          <div className={`h-full rounded-full ${tone}`} style={{ width: `${Math.max(share * 100, usedBytes > 0 ? 1 : 0)}%` }} />
        </div>
      )}
      <p className="text-xs text-gray-500">
        Private recordings count; recordings you publish in the Library don&rsquo;t.
        {left !== null && ` ${formatBytes(left)} left.`}
        {storage.bonusBytes > 0 && ` Includes ${formatBytes(storage.bonusBytes)} extra from MyMusic.Coach.`}
        {(storage.planBytes ?? 0) > 0 && ` Includes ${formatBytes(storage.planBytes!)} from your storage plan.`}
      </p>
      {storage.grace && (
        <div className="space-y-1 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-900" role="alert" data-testid="storage-grace">
          <p className="font-medium">Your storage plan has ended. Your private recordings are {formatBytes(storage.grace.overBytes)} above your space.</p>
          <p>
            On {formatDay(storage.grace.deleteOn)} we delete private recordings, newest first, until they fit. Before then, download them, delete or
            publish some, or choose a storage plan again.
          </p>
        </div>
      )}
      {storage.zipUrl && (
        <p className="text-sm">
          <a href={storage.zipUrl} className="font-medium text-primary-700 hover:underline" data-testid="recordings-zip" download>
            Download all private recordings as .zip
          </a>
        </p>
      )}
      {left !== null && left <= 0 && !storage.grace && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800" role="status">
          Your space is full. Delete private recordings or publish some in the Library to upload more.
        </p>
      )}
      {storage.largest.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer select-none text-gray-600">Largest private recordings</summary>
          <ul className="mt-2 space-y-1">
            {storage.largest.map((row) => (
              <li key={row.id} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{row.title}</span>
                <span className="shrink-0 tabular-nums text-xs text-gray-500">{formatBytes(row.bytes)}</span>
                {onDelete && (
                  <button type="button" onClick={() => onDelete(row.id)} className="shrink-0 text-xs text-red-700 hover:underline">Delete</button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

// The new files' total against the space left (a file you already have
// counts nothing on the server, so this may refuse slightly early - never late).
// Every upload needs room - one to be published too, since it stays private
// until an admin approves it (admins have no limit).
export function spaceProblem(storage: RecordingStorage | undefined, _visibility: RecordingVisibility, bytes: number): string | null {
  if (!storage || storage.limitBytes === null) return null;
  const left = storage.limitBytes - storage.usedBytes;
  if (left <= 0) return 'Your recording space is full. Delete private recordings, or publish some in the Library - published recordings use no space.';
  if (bytes > left) return `These files need ${formatBytes(bytes)}, but only ${formatBytes(left)} is left. Delete private recordings, publish some, or choose fewer files.`;
  return null;
}

