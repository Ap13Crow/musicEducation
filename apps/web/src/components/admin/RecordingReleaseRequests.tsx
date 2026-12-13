'use client';

import { useState } from 'react';
import Link from 'next/link';
import { gql, useMutation, useQuery } from '@apollo/client';
import { Check, Globe2, X } from 'lucide-react';

// Admin → Library use: requests to publish a private recording (teacher
// uploads and digitised records - API lib/recordingRelease.ts). The owner
// passed the copyright rule; the admin listens, checks the statement and
// approves (the recording goes public under the grant) or rejects with a
// reason the owner reads in their e-mail. Decisions are audited.

const REQUESTS = gql`
  query AdminRecordingReleaseRequests($status: String) {
    adminRecordingReleaseRequests(status: $status) {
      id status basis firstPublishedYear copyright rightsHolder reason createdAt decidedAt
      composers { name deathYear traditional }
      requester { id name email role }
      item { id title creator performers date fromOrder { number } }
    }
  }
`;
const DECIDE = gql`
  mutation DecideRecordingRelease($id: ID!, $approve: Boolean!, $reason: String) {
    decideRecordingRelease(id: $id, approve: $approve, reason: $reason) { id status reason decidedAt }
  }
`;

const STATUSES = [
  { value: 'PENDING', label: 'Waiting' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'WITHDRAWN', label: 'Withdrawn' },
];
const day = (value: string) => new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

function Statement({ request }: { request: any }) {
  if (request.basis === 'OWN') return <>Own recording: holds the rights to the performance and the music.</>;
  const composers = request.composers.map((composer: any) => (composer.traditional ? `${composer.name || 'Traditional'} (traditional)` : `${composer.name} (died ${composer.deathYear})`));
  return <>Historic recording, first published {request.firstPublishedYear}; music by {composers.join(', ')}.</>;
}

function Decision({ request, onDone }: { request: any; onDone(): void }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [decide, { loading }] = useMutation(DECIDE);
  async function send(approve: boolean) {
    setError('');
    try {
      await decide({ variables: { id: request.id, approve, reason: approve ? null : reason } });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work.');
    }
  }
  if (rejecting) {
    return (
      <div className="space-y-2">
        <label className="block text-sm font-medium text-gray-700">
          Reason (the owner reads it)
          <textarea className="input mt-1" rows={2} maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        <div className="flex gap-2">
          <button type="button" className="btn-secondary" onClick={() => setRejecting(false)}>Back</button>
          <button type="button" disabled={loading || reason.trim().length < 3} onClick={() => void send(false)} className="inline-flex items-center rounded-lg bg-red-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50">
            Reject
          </button>
        </div>
        {error && <p className="text-sm text-red-700">{error}</p>}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" disabled={loading} onClick={() => void send(true)} className="btn-primary"><Check className="mr-1 h-4 w-4" /> Approve</button>
      <button type="button" onClick={() => setRejecting(true)} className="btn-secondary"><X className="mr-1 h-4 w-4" /> Reject…</button>
      {error && <p className="w-full text-sm text-red-700">{error}</p>}
    </div>
  );
}

export function RecordingReleaseRequests() {
  const [status, setStatus] = useState('PENDING');
  const { data, loading, refetch } = useQuery(REQUESTS, { variables: { status }, fetchPolicy: 'cache-and-network' });
  const requests: any[] = data?.adminRecordingReleaseRequests ?? [];
  return (
    <section className="card p-6" data-testid="admin-release-requests">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-lg font-semibold"><Globe2 className="h-5 w-5 text-primary-600" /> Requests to publish</h2>
        <label className="text-sm text-gray-700">
          <span className="sr-only">Show</span>
          <select className="input w-auto" value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Show requests">
            {STATUSES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
      </div>
      <p className="mt-1 text-sm text-gray-600">Listen first, then check the statement. Approved recordings go public under the rights grant the owner accepted.</p>
      {loading && !data && <p className="mt-4 text-sm text-gray-500">Loading…</p>}
      {data && requests.length === 0 && <p className="mt-4 text-sm text-gray-500">{status === 'PENDING' ? 'No requests waiting.' : 'None.'}</p>}
      <ul className="mt-4 space-y-4">
        {requests.map((request) => (
          <li key={request.id} className="space-y-2 rounded-xl border border-gray-200 p-4" data-testid="admin-release-request">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <Link href={`/library/${request.item?.id}`} className="font-medium text-primary-700 hover:underline">{request.item?.title ?? 'Deleted recording'}</Link>
              <span className="text-xs text-gray-500">asked {day(request.createdAt)}{request.decidedAt ? ` · decided ${day(request.decidedAt)}` : ''}</span>
            </div>
            <p className="text-sm text-gray-600">{[request.item?.creator, request.item?.performers, request.item?.date].filter(Boolean).join(' · ')}</p>
            <p className="text-sm text-gray-700"><Statement request={request} /></p>
            <p className="text-sm text-gray-700">
              {request.copyright === 'PUBLIC_DOMAIN' ? 'Public domain' : `Copyright kept by ${request.rightsHolder}`}
              {' · '}
              {request.requester ? `${request.requester.name ?? 'No name'} (${request.requester.email ?? 'no e-mail'}, ${request.requester.role?.toLowerCase()})` : 'Account deleted'}
              {request.item?.fromOrder ? ` · digitised in ${request.item.fromOrder.number}` : ''}
            </p>
            {request.reason && <p className="text-sm text-red-700">Reason: {request.reason}</p>}
            {request.status === 'PENDING' && <Decision request={request} onDone={() => void refetch()} />}
          </li>
        ))}
      </ul>
    </section>
  );
}
