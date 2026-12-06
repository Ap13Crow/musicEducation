'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { gql, useMutation, useQuery } from '@apollo/client';
import { ArrowLeft, CheckCircle2 } from 'lucide-react';
import { AttachmentPicker, MessageList, shortTime, STATUS_STYLES, TICKET_FIELDS, useAttachments } from '@/components/support/shared';
import { useSession } from 'next-auth/react';

// One support request: the conversation, the linked order's timeline, a
// reply box and "this is solved". Guests open it with ?key= from our e-mail.

const GET = gql`query SupportTicket($number: String!, $key: String) { supportTicket(number: $number, key: $key) { ${TICKET_FIELDS} } }`;
const REPLY = gql`mutation ReplySupportTicket($number: String!, $key: String, $body: String!, $attachments: [SupportAttachmentInput!]) { replySupportTicket(number: $number, key: $key, body: $body, attachments: $attachments) { ${TICKET_FIELDS} } }`;
const RESOLVE = gql`mutation ResolveMySupportTicket($number: String!, $key: String) { resolveMySupportTicket(number: $number, key: $key) { ${TICKET_FIELDS} } }`;

function SupportTicketPageInner() {
  const params = useParams<{ number: string }>();
  const key = useSearchParams().get('key');
  const { status } = useSession();
  const { data, loading, error } = useQuery(GET, { variables: { number: params.number, key }, skip: status === 'loading', fetchPolicy: 'cache-and-network', pollInterval: 60_000 });
  const [reply, { loading: sending }] = useMutation(REPLY);
  const [resolve] = useMutation(RESOLVE);
  const { files, setFiles, upload } = useAttachments();
  const [body, setBody] = useState('');
  const [message, setMessage] = useState('');
  const ticket = data?.supportTicket;
  const signedIn = status === 'authenticated';

  if (error) return <main className="mx-auto box-content max-w-3xl px-6 py-16 text-gray-600">This request can&rsquo;t be found. If you opened it without an account, use the link in our e-mail.</main>;
  if (!ticket) return <main className="mx-auto box-content max-w-3xl px-6 py-16 text-gray-500">{loading ? 'Loading…' : ''}</main>;

  async function onReply(event: React.FormEvent) {
    event.preventDefault();
    setMessage('');
    try {
      const attachments = signedIn ? await upload() : [];
      await reply({ variables: { number: ticket.number, key, body, attachments } });
      setBody('');
      setFiles([]);
    } catch (e: any) {
      setMessage(e?.graphQLErrors?.[0]?.message ?? e?.message ?? 'Your reply could not be sent.');
    }
  }

  return (
    <main className="mx-auto box-content max-w-5xl px-6 py-10">
      <Link href={signedIn ? '/support' : '/support/new'} className="mb-4 flex w-fit items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
        <ArrowLeft className="h-4 w-4" /> Help &amp; support
      </Link>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-ink sm:text-3xl">{ticket.subject}</h1>
          <p className="mt-1 text-sm text-muted">{ticket.number} · {ticket.typeLabel} · opened {shortTime(ticket.createdAt)}</p>
        </div>
        <span className={`rounded-full px-3 py-1 text-sm font-semibold ${STATUS_STYLES[ticket.status]}`} data-testid="ticket-status">{ticket.statusLabel}</span>
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <section className="space-y-6">
          <div className="rounded-xl border border-gray-200 bg-gray-50 p-4 sm:p-5">
            <MessageList messages={ticket.messages} />
          </div>
          {ticket.canReply ? (
            <form onSubmit={onReply} className="card space-y-3 p-5">
              <label className="block text-sm">
                <span className="font-medium text-gray-700">{ticket.status === 'RESOLVED' ? 'Not solved after all? Reply to reopen' : 'Your reply'}</span>
                <textarea value={body} onChange={(event) => setBody(event.target.value)} rows={4} maxLength={10000} required className="input mt-1 w-full" />
              </label>
              {signedIn && <AttachmentPicker files={files} setFiles={setFiles} />}
              {message && <p className="text-sm text-red-700" role="alert">{message}</p>}
              <div className="flex flex-wrap items-center gap-3">
                <button type="submit" disabled={sending} className="btn-primary">{sending ? 'Sending…' : 'Send'}</button>
                {ticket.canResolve && (
                  <button type="button" onClick={() => resolve({ variables: { number: ticket.number, key } })} className="inline-flex items-center gap-1 text-sm text-green-700 hover:underline">
                    <CheckCircle2 className="h-4 w-4" /> This is solved
                  </button>
                )}
              </div>
            </form>
          ) : (
            <p className="card p-5 text-sm text-muted">This request is closed. <Link href="/support/new" className="text-primary-700 underline">Open a new one</Link> if you need more help.</p>
          )}
        </section>

        {ticket.order && (
          <aside className="card h-fit space-y-3 p-5">
            <h2 className="text-sm font-semibold text-ink">Order {ticket.order.number}</h2>
            <p className="text-sm text-gray-700">{ticket.order.statusLabel}</p>
            {signedIn && <Link href={`/library/digitise/orders/${ticket.order.number}`} className="text-sm text-primary-700 hover:underline">Open the order</Link>}
            <ol className="space-y-2 border-l-2 border-primary-100 pl-3 text-xs">
              {[...ticket.order.events].reverse().slice(0, 8).map((event: any) => (
                <li key={event.id}>
                  <p className="text-gray-800">{event.message}</p>
                  <p className="text-muted">{new Date(event.createdAt).toLocaleDateString()}</p>
                </li>
              ))}
            </ol>
          </aside>
        )}
      </div>
    </main>
  );
}

export default function SupportTicketPage() {
  return (
    <Suspense fallback={null}>
      <SupportTicketPageInner />
    </Suspense>
  );
}
