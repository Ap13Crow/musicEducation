'use client';

import Link from 'next/link';
import { gql, useQuery } from '@apollo/client';
import { useSession } from 'next-auth/react';
import { ChevronRight, LifeBuoy, Plus } from 'lucide-react';
import { STATUS_STYLES } from '@/components/support/shared';

// Help & support: the customer's requests, and a way to open a new one.

const GET_TICKETS = gql`
  query MySupportTickets {
    mySupportTickets { id number subject typeLabel status statusLabel updatedAt order { number } }
  }
`;

export default function SupportPage() {
  const { status } = useSession();
  const { data, loading, error } = useQuery(GET_TICKETS, { skip: status !== 'authenticated', fetchPolicy: 'cache-and-network' });
  const tickets: any[] = data?.mySupportTickets ?? [];
  return (
    <main className="mx-auto box-content max-w-4xl px-6 py-10">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <h1 className="flex items-center gap-2 text-3xl font-bold text-ink"><LifeBuoy className="h-7 w-7 text-primary-600" /> Help &amp; support</h1>
        <Link href="/support/new" className="btn-primary inline-flex items-center gap-1.5"><Plus className="h-4 w-4" /> New request</Link>
      </div>
      <p className="mb-6 max-w-2xl text-muted">
        A problem with a pickup, a recording, your originals or a payment? Open a request - we answer within one working day and keep you updated here and by e-mail until it is solved.
      </p>
      {status === 'unauthenticated' ? (
        <p className="text-sm text-muted">You can open a request without an account. Signed in, you also see all your requests here.</p>
      ) : error ? (
        <p className="text-gray-600">Your requests can&rsquo;t be loaded right now.</p>
      ) : loading && !data ? (
        <p className="text-gray-500">Loading…</p>
      ) : tickets.length === 0 ? (
        <div className="card p-8 text-center text-muted">No requests yet.</div>
      ) : (
        <ul className="card divide-y divide-gray-100" data-testid="ticket-list">
          {tickets.map((ticket) => (
            <li key={ticket.id}>
              <Link href={`/support/${ticket.number}`} className="flex items-center justify-between gap-4 px-5 py-4 hover:bg-gray-50">
                <span className="min-w-0">
                  <span className="block truncate font-medium text-ink">{ticket.subject}</span>
                  <span className="text-sm text-muted">
                    {ticket.number} · {ticket.typeLabel}{ticket.order ? ` · ${ticket.order.number}` : ''} · {new Date(ticket.updatedAt).toLocaleDateString()}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_STYLES[ticket.status]}`}>{ticket.statusLabel}</span>
                  <ChevronRight className="h-4 w-4 text-gray-400" />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
