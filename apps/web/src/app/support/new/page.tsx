'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { gql, useMutation, useQuery } from '@apollo/client';
import { useSession } from 'next-auth/react';
import { ArrowLeft } from 'lucide-react';
import { AttachmentPicker, RecordingPicker, useAttachments, type RecordingChoice } from '@/components/support/shared';

// Open a support request - signed in (linked to one of your orders) or as
// a guest with your e-mail. Prefilled from the order page (?order=&type=).

const GET_CONTEXT = gql`
  query SupportNewContext($signedIn: Boolean!) {
    supportTicketTypes { type label }
    myDigitisationOrders @include(if: $signedIn) { number statusLabel createdAt }
  }
`;
const ORDER_RECORDINGS = gql`
  query SupportOrderRecordings($number: String!) {
    digitisationOrder(number: $number) { number recordings { id title } }
  }
`;
const CREATE = gql`
  mutation CreateSupportTicket($input: CreateSupportTicketInput!) {
    createSupportTicket(input: $input) { number key }
  }
`;

function NewSupportRequestPageInner() {
  const search = useSearchParams();
  const router = useRouter();
  const { status } = useSession();
  const signedIn = status === 'authenticated';
  const { data } = useQuery(GET_CONTEXT, { variables: { signedIn }, skip: status === 'loading' });
  const [create, { loading }] = useMutation(CREATE);
  const { files, setFiles, upload } = useAttachments();
  const [type, setType] = useState(search.get('type') ?? '');
  const [orderNumber, setOrderNumber] = useState(search.get('order') ?? '');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [guestName, setGuestName] = useState('');
  const [error, setError] = useState('');
  const preselected = search.get('item');
  const [chosen, setChosen] = useState<RecordingChoice>(preselected ? { [preselected]: { at: '', note: '' } } : {});
  const { data: orderData } = useQuery(ORDER_RECORDINGS, { variables: { number: orderNumber }, skip: !signedIn || !orderNumber });
  const recordings: Array<{ id: string; title: string }> = orderNumber && orderData?.digitisationOrder?.number === orderNumber ? orderData.digitisationOrder.recordings : [];
  // Keep only choices that belong to the order now selected.
  const chosenForOrder = Object.fromEntries(Object.entries(chosen).filter(([id]) => recordings.some((recording) => recording.id === id)));
  const isQuality = type === 'QUALITY';

  useEffect(() => {
    if (!type && data?.supportTicketTypes?.length) setType(orderNumber ? 'DELIVERY' : 'OTHER');
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    try {
      const attachments = signedIn ? await upload() : [];
      const { data: result } = await create({
        variables: {
          input: {
            type,
            subject,
            body,
            orderNumber: orderNumber || null,
            attachments,
            recordings: Object.entries(chosenForOrder).map(([itemId, entry]) => ({ itemId, at: entry.at || null, note: entry.note || null })),
            ...(signedIn ? {} : { guestEmail, guestName: guestName || null }),
          },
        },
      });
      const { number, key } = result.createSupportTicket;
      router.push(key ? `/support/${number}?key=${encodeURIComponent(key)}` : `/support/${number}`);
    } catch (e: any) {
      setError(e?.graphQLErrors?.[0]?.message ?? e?.message ?? 'Your request could not be sent.');
    }
  }

  const orders: any[] = data?.myDigitisationOrders ?? [];
  return (
    <main className="mx-auto box-content max-w-2xl px-6 py-10">
      <Link href="/support" className="mb-4 flex w-fit items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
        <ArrowLeft className="h-4 w-4" /> Help &amp; support
      </Link>
      <h1 className="mb-6 text-3xl font-bold text-ink">New request</h1>
      <form onSubmit={onSubmit} className="card space-y-4 p-6">
        {!signedIn && status !== 'loading' && (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              <span className="font-medium text-gray-700">Your name</span>
              <input value={guestName} onChange={(event) => setGuestName(event.target.value)} autoComplete="name" className="input mt-1 w-full" />
            </label>
            <label className="block text-sm">
              <span className="font-medium text-gray-700">Your e-mail</span>
              <input type="email" value={guestEmail} onChange={(event) => setGuestEmail(event.target.value)} autoComplete="email" required className="input mt-1 w-full" />
            </label>
            <p className="text-xs text-muted sm:col-span-2">We send a private link to your request to this address. Signed in, you can also attach photos.</p>
          </div>
        )}
        <label className="block text-sm">
          <span className="font-medium text-gray-700">What is it about?</span>
          <select value={type} onChange={(event) => setType(event.target.value)} className="input mt-1 w-full" required>
            {(data?.supportTicketTypes ?? []).map((entry: any) => <option key={entry.type} value={entry.type}>{entry.label}</option>)}
          </select>
        </label>
        <label className="block text-sm">
          <span className="font-medium text-gray-700">Order (optional)</span>
          {signedIn ? (
            <select value={orderNumber} onChange={(event) => setOrderNumber(event.target.value)} className="input mt-1 w-full">
              <option value="">No order</option>
              {orders.map((order) => <option key={order.number} value={order.number}>{order.number} - {order.statusLabel}</option>)}
            </select>
          ) : (
            <input value={orderNumber} onChange={(event) => setOrderNumber(event.target.value)} placeholder="MMC-D-…" className="input mt-1 w-full" />
          )}
        </label>
        <label className="block text-sm">
          <span className="font-medium text-gray-700">Subject</span>
          <input value={subject} onChange={(event) => setSubject(event.target.value)} maxLength={200} required className="input mt-1 w-full" />
        </label>
        <label className="block text-sm">
          <span className="font-medium text-gray-700">Message</span>
          <textarea value={body} onChange={(event) => setBody(event.target.value)} rows={7} maxLength={10000} required className="input mt-1 w-full" placeholder={isQuality ? 'What is wrong with the recording? Tick the recordings below and say where you hear it.' : 'What happened?'} />
        </label>
        {signedIn && recordings.length > 0 && (isQuality || Object.keys(chosenForOrder).length > 0) && (
          <RecordingPicker recordings={recordings} value={chosenForOrder} onChange={setChosen} />
        )}
        {signedIn && isQuality && !orderNumber && (
          <p className="text-xs text-muted">Choose the order above to pick the recordings concerned.</p>
        )}
        {signedIn && (
          <AttachmentPicker
            files={files}
            setFiles={setFiles}
            label={isQuality ? 'Attach photos or PDF (for a damaged CD, USB stick or original)' : 'Attach photos or PDF'}
          />
        )}
        {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
        <button type="submit" disabled={loading || status === 'loading'} className="btn-primary">{loading ? 'Sending…' : 'Send request'}</button>
      </form>
    </main>
  );
}

export default function NewSupportRequestPage() {
  return (
    <Suspense fallback={null}>
      <NewSupportRequestPageInner />
    </Suspense>
  );
}
