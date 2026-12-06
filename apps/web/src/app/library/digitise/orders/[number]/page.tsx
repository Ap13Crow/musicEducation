'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { gql, useMutation, useQuery } from '@apollo/client';
import { signIn, useSession } from 'next-auth/react';
import { ArrowLeft, Check, CircleDot, Printer } from 'lucide-react';
import { COUNTRY_NAMES, formatMoney, formatPickupDate } from '@/lib/digitisation';

// One digitisation order: where it is, its timeline, what was ordered, the
// packing slip to put in the box, and cancel / pay now while that is still
// possible. Stripe returns here after payment (?session_id=…).

const ORDER_FIELDS = `
  id number status statusLabel currency totalCents itemCount originalsChoice pickupDate pickupAddress returnAddress
  insured declaredValueCents shippingEstimated canCancel canPay createdAt paidAt customerNotes
  lines { sku label quantity totalCents }
  events { id type message createdAt }
`;
const GET_ORDER = gql`query DigitisationOrder($number: String!) { digitisationOrder(number: $number) { ${ORDER_FIELDS} } }`;
const RECONCILE = gql`mutation ReconcileDigitisationPayment($sessionId: String!) { reconcileDigitisationPayment(sessionId: $sessionId) { ${ORDER_FIELDS} } }`;
const CANCEL = gql`mutation CancelDigitisationOrder($number: String!, $reason: String) { cancelDigitisationOrder(number: $number, reason: $reason) { ${ORDER_FIELDS} } }`;
const PAY = gql`mutation PayDigitisationOrder($number: String!) { payDigitisationOrder(number: $number) { number checkoutUrl } }`;

const STEPS = [
  { status: 'PAID', label: 'Paid' },
  { status: 'PICKUP_BOOKED', label: 'Pickup booked' },
  { status: 'IN_TRANSIT', label: 'On the way' },
  { status: 'RECEIVED', label: 'Arrived' },
  { status: 'IN_PROGRESS', label: 'Digitising' },
  { status: 'FILES_READY', label: 'Ready to listen' },
  { status: 'COMPLETED', label: 'Completed' },
];
const ORDER_RANK = ['PENDING_PAYMENT', 'PAID', 'PICKUP_BOOKED', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'QUALITY_CHECK', 'FILES_READY', 'RETURN_SHIPPED', 'COMPLETED'];
const ORIGINALS = { RETURN: 'Sent back to you', DONATE: 'Passed on for reuse', DISPOSE: 'Recycled' } as Record<string, string>;

function Address({ value }: { value: any }) {
  if (!value) return null;
  return (
    <address className="not-italic text-sm leading-relaxed text-gray-700">
      {value.name}<br />
      {value.company && <>{value.company}<br /></>}
      {value.street1}<br />
      {value.street2 && <>{value.street2}<br /></>}
      {value.postalCode} {value.city}{value.region ? `, ${value.region}` : ''}<br />
      {COUNTRY_NAMES[value.country] ?? value.country}<br />
      {value.phone}
    </address>
  );
}

export default function DigitisationOrderPage() {
  const params = useParams<{ number: string }>();
  const search = useSearchParams();
  const router = useRouter();
  const { status } = useSession();
  const number = params.number;
  const sessionId = search.get('session_id');
  const { data, loading, error, refetch } = useQuery(GET_ORDER, { variables: { number }, skip: status !== 'authenticated', fetchPolicy: 'cache-and-network' });
  const [reconcile] = useMutation(RECONCILE);
  const [cancel, { loading: cancelling }] = useMutation(CANCEL);
  const [pay, { loading: paying }] = useMutation(PAY);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const reconciled = useRef(false);
  const order = data?.digitisationOrder;

  useEffect(() => {
    if (!sessionId || status !== 'authenticated' || reconciled.current) return;
    reconciled.current = true;
    reconcile({ variables: { sessionId } })
      .then(() => {
        refetch();
        router.replace(`/library/digitise/orders/${number}`);
      })
      .catch(() => setMessage({ ok: false, text: 'We are still confirming your payment - this page updates in a moment.' }));
  }, [sessionId, status]); // eslint-disable-line react-hooks/exhaustive-deps

  if (status === 'unauthenticated') {
    return (
      <main className="mx-auto box-content max-w-3xl px-6 py-20 text-center">
        <button type="button" onClick={() => signIn('keycloak', { callbackUrl: `/library/digitise/orders/${number}` })} className="btn-primary">Sign in to see your order</button>
      </main>
    );
  }
  if (error) return <main className="mx-auto box-content max-w-3xl px-6 py-16 text-gray-600">This order can&rsquo;t be found.</main>;
  if (!order) return <main className="mx-auto box-content max-w-3xl px-6 py-16 text-gray-500">{loading ? 'Loading…' : ''}</main>;

  const rank = ORDER_RANK.indexOf(order.status);
  const closed = ['CANCELLED', 'REFUNDED'].includes(order.status);
  const payment = search.get('payment');

  async function onCancel() {
    const paid = order.status !== 'PENDING_PAYMENT';
    if (!window.confirm(paid ? `Cancel order ${order.number}? You get the full ${formatMoney(order.totalCents, order.currency)} back.` : `Cancel order ${order.number}?`)) return;
    setMessage(null);
    try {
      await cancel({ variables: { number: order.number } });
      setMessage({ ok: true, text: paid ? 'Cancelled - the refund is on its way to your card.' : 'Order cancelled.' });
    } catch (e: any) {
      setMessage({ ok: false, text: e?.graphQLErrors?.[0]?.message ?? 'The order could not be cancelled.' });
    }
  }

  async function onPay() {
    setMessage(null);
    try {
      const { data: result } = await pay({ variables: { number: order.number } });
      if (result.payDigitisationOrder.checkoutUrl) window.location.assign(result.payDigitisationOrder.checkoutUrl);
    } catch (e: any) {
      setMessage({ ok: false, text: e?.graphQLErrors?.[0]?.message ?? 'Payment cannot be opened right now - please try again shortly.' });
    }
  }

  return (
    <main className="min-h-screen bg-gray-50 print:bg-white">
      <div className="mx-auto box-content max-w-5xl px-6 py-8 print:hidden">
        <Link href="/library/digitise/orders" className="mb-4 flex w-fit items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
          <ArrowLeft className="h-4 w-4" /> My orders
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-ink">Order {order.number}</h1>
            <p className="mt-1 text-sm text-muted">Placed {new Date(order.createdAt).toLocaleString()} · {order.itemCount} item{order.itemCount === 1 ? '' : 's'}</p>
          </div>
          <span className={`rounded-full px-3 py-1 text-sm font-semibold ${closed ? 'bg-gray-100 text-gray-700' : order.status === 'ON_HOLD' ? 'bg-amber-100 text-amber-900' : 'bg-primary-50 text-primary-800'}`} data-testid="order-status">
            {order.statusLabel}
          </span>
        </div>

        {sessionId && order.status === 'PENDING_PAYMENT' && <p className="mt-4 rounded-lg bg-blue-50 px-4 py-3 text-sm text-blue-900">Confirming your payment…</p>}
        {payment === 'cancelled' && order.status === 'PENDING_PAYMENT' && <p className="mt-4 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">The payment was not completed. You can pay now or cancel the order.</p>}
        {payment === 'unavailable' && order.status === 'PENDING_PAYMENT' && <p className="mt-4 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">Your order is saved, but the payment page could not be opened. Please try &ldquo;Pay now&rdquo; in a moment.</p>}
        {message && <p className={`mt-4 rounded-lg px-4 py-3 text-sm ${message.ok ? 'bg-green-50 text-green-800' : 'bg-red-50 text-red-800'}`} role="status">{message.text}</p>}

        {!closed && rank >= 1 && (
          <ol className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7" aria-label="Progress">
            {STEPS.map((step) => {
              const stepRank = ORDER_RANK.indexOf(step.status);
              const done = rank >= stepRank;
              const current = step.status === [...STEPS].reverse().find((s) => ORDER_RANK.indexOf(s.status) <= rank)?.status;
              return (
                <li key={step.status} className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm ${done ? 'border-primary-200 bg-white text-primary-800' : 'border-gray-200 text-gray-400'}`}>
                  {done ? (current ? <CircleDot className="h-4 w-4 shrink-0" /> : <Check className="h-4 w-4 shrink-0" />) : <span className="h-4 w-4 shrink-0 rounded-full border border-gray-300" />}
                  {step.label}
                </li>
              );
            })}
          </ol>
        )}

        <div className="mt-8 grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="space-y-6">
            <section className="card p-5">
              <h2 className="mb-3 text-lg font-semibold text-ink">What happened so far</h2>
              <ol className="space-y-3 border-l-2 border-primary-100 pl-4">
                {[...order.events].reverse().map((event: any) => (
                  <li key={event.id} className="relative">
                    <span className="absolute -left-[1.4rem] top-1.5 h-2.5 w-2.5 rounded-full bg-primary-500" />
                    <p className="text-sm text-gray-800">{event.message}</p>
                    <p className="text-xs text-muted">{new Date(event.createdAt).toLocaleString()}</p>
                  </li>
                ))}
              </ol>
            </section>

            <section className="card p-5">
              <h2 className="mb-3 text-lg font-semibold text-ink">Your order</h2>
              <ul className="space-y-1.5 text-sm">
                {order.lines.map((line: any, index: number) => (
                  <li key={index} className={`flex justify-between gap-3 ${line.totalCents < 0 ? 'text-emerald-700' : 'text-gray-700'}`}>
                    <span>{line.quantity > 1 ? `${line.quantity} × ` : ''}{line.label}</span>
                    <span className="tabular-nums">{line.totalCents < 0 ? '−' : ''}{formatMoney(Math.abs(line.totalCents), order.currency)}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-3 flex justify-between border-t border-gray-100 pt-3 font-semibold text-ink">
                <span>Total</span>
                <span className="tabular-nums">{formatMoney(order.totalCents, order.currency)}</span>
              </div>
              {order.customerNotes && <p className="mt-4 rounded-lg bg-gray-50 p-3 text-sm text-gray-700">Your note: {order.customerNotes}</p>}
            </section>
          </div>

          <aside className="space-y-6">
            {(order.canPay || order.canCancel) && (
              <section className="card space-y-3 p-5">
                {order.canPay && <button type="button" onClick={onPay} disabled={paying} className="btn-primary w-full">{paying ? 'Opening…' : `Pay ${formatMoney(order.totalCents, order.currency)} now`}</button>}
                {order.canCancel && (
                  <button type="button" onClick={onCancel} disabled={cancelling} className="btn-secondary w-full">
                    {order.status === 'PENDING_PAYMENT' ? 'Cancel order' : 'Cancel and refund'}
                  </button>
                )}
                {order.canCancel && order.status !== 'PENDING_PAYMENT' && <p className="text-xs text-muted">Possible until the courier is booked.</p>}
              </section>
            )}
            <section className="card space-y-4 p-5">
              <div>
                <h3 className="mb-1 text-sm font-semibold text-ink">Pickup on {formatPickupDate(order.pickupDate)}</h3>
                <Address value={order.pickupAddress} />
              </div>
              <div>
                <h3 className="mb-1 text-sm font-semibold text-ink">Originals afterwards</h3>
                <p className="text-sm text-gray-700">{ORIGINALS[order.originalsChoice]}</p>
                {order.originalsChoice === 'RETURN' && order.returnAddress && JSON.stringify(order.returnAddress) !== JSON.stringify(order.pickupAddress) && (
                  <div className="mt-2"><Address value={order.returnAddress} /></div>
                )}
              </div>
              {order.insured && <p className="text-sm text-gray-700">Insured for {formatMoney(order.declaredValueCents, order.currency)}.</p>}
            </section>
            <section className="card space-y-2 p-5" data-testid="order-help">
              <h3 className="text-sm font-semibold text-ink">A problem with this order?</h3>
              <ul className="space-y-1 text-sm">
                {[['DELIVERY', 'Pickup or delivery'], ['QUALITY', 'Quality of a recording'], ['ORIGINALS', 'My originals'], ['BILLING', 'Payment or refund']].map(([type, label]) => (
                  <li key={type}><Link href={`/support/new?order=${order.number}&type=${type}`} className="text-primary-700 hover:underline">{label}</Link></li>
                ))}
              </ul>
            </section>
            {!closed && rank >= 1 && rank <= ORDER_RANK.indexOf('PICKUP_BOOKED') && (
              <section className="card space-y-2 p-5">
                <h3 className="text-sm font-semibold text-ink">Packing slip</h3>
                <p className="text-sm text-muted">Print it and put it in the box, on top of your recordings.</p>
                <button type="button" onClick={() => window.print()} className="btn-secondary inline-flex items-center gap-2"><Printer className="h-4 w-4" /> Print packing slip</button>
              </section>
            )}
          </aside>
        </div>
      </div>

      {/* Packing slip - only printed */}
      <section className="hidden p-10 text-black print:block">
        <p className="text-sm">mymusic.coach - digitisation service</p>
        <h1 className="mt-2 text-4xl font-bold">{order.number}</h1>
        <p className="mt-2">{order.pickupAddress?.name} · {order.itemCount} item{order.itemCount === 1 ? '' : 's'} · pickup {formatPickupDate(order.pickupDate)}</p>
        <table className="mt-6 w-full text-left">
          <thead><tr><th className="border-b py-1">Item</th><th className="border-b py-1 text-right">Quantity</th></tr></thead>
          <tbody>
            {order.lines.filter((line: any) => ['CASSETTE', 'VINYL_LP', 'VINYL_SINGLE', 'SHELLAC_78', 'AUDIO_CD'].includes(line.sku)).map((line: any) => (
              <tr key={line.sku}><td className="border-b py-1">{line.label}</td><td className="border-b py-1 text-right">{line.quantity}</td></tr>
            ))}
          </tbody>
        </table>
        <p className="mt-6">Originals afterwards: {ORIGINALS[order.originalsChoice]}</p>
        <p className="mt-8 text-sm">Please wrap each record and tape on its own, fill gaps so nothing moves, and keep this sheet on top inside the box.</p>
      </section>
    </main>
  );
}
