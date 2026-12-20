'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { gql, useMutation, useQuery } from '@apollo/client';
import { signIn, useSession } from 'next-auth/react';
import { ArrowLeft, Check, CircleDot, Download, ExternalLink, Headphones, LifeBuoy, Printer, Truck } from 'lucide-react';
import { hasRole } from '@/lib/roles';
import { COUNTRY_NAMES, formatMoney } from '@/lib/digitisation';
import { ReturnLabelCard, SendToCard } from '@/components/digitisation/OwnShippingCards';

// One digitisation order: where it is, its timeline, what was ordered, the
// packing slip to put in the box, and cancel / pay now while that is still
// possible. Stripe returns here after payment (?session_id=…).

const ORDER_FIELDS = `
  id number status statusLabel country currency totalCents itemCount originalsChoice pickupAddress returnAddress
  deliveryMethod returnMethod steps sendTo canReportShipment canUploadReturnLabel
  ownShipment { carrier trackingNumber shippedAt }
  returnLabel { name carrier trackingNumber uploadedAt url }
  insured declaredValueCents shippingEstimated canCancel canPay createdAt paidAt customerNotes
  lines { sku label quantity totalCents }
  events { id type message createdAt }
  shipments { id direction label status statusLabel trackingCode trackingUrl labelUrl forms dropOff lastError createdAt }
  shippingError shippingAttempts
  recordings { id title } zipUrl
`;
const GET_ORDER = gql`query DigitisationOrder($number: String!) { digitisationOrder(number: $number) { ${ORDER_FIELDS} } }`;
const RECONCILE = gql`mutation ReconcileDigitisationPayment($sessionId: String!) { reconcileDigitisationPayment(sessionId: $sessionId) { ${ORDER_FIELDS} } }`;
const CANCEL = gql`mutation CancelDigitisationOrder($number: String!, $reason: String) { cancelDigitisationOrder(number: $number, reason: $reason) { ${ORDER_FIELDS} } }`;
const RETRY_SHIPPING = gql`mutation RetryDigitisationShipping($number: String!, $approvedCostCents: Int) { retryDigitisationShipping(number: $number, approvedCostCents: $approvedCostCents) { ${ORDER_FIELDS} } }`;
const RETURN_LABEL = gql`mutation BuyDigitisationReturnLabel($number: String!, $approvedCostCents: Int) { buyDigitisationReturnLabel(number: $number, approvedCostCents: $approvedCostCents) { ${ORDER_FIELDS} } }`;
const REPORT_SHIPMENT = gql`mutation ReportDigitisationShipment($number: String!, $carrier: String, $trackingNumber: String) { reportDigitisationShipment(number: $number, carrier: $carrier, trackingNumber: $trackingNumber) { ${ORDER_FIELDS} } }`;
const UPLOAD_RETURN_LABEL = gql`mutation UploadDigitisationReturnLabel($number: String!, $file: DigitisationReturnLabelFile!, $carrier: String, $trackingNumber: String) { uploadDigitisationReturnLabel(number: $number, file: $file, carrier: $carrier, trackingNumber: $trackingNumber) { ${ORDER_FIELDS} } }`;
const HAND_OVER = gql`mutation HandOverDigitisationReturn($number: String!) { handOverDigitisationReturn(number: $number) { ${ORDER_FIELDS} } }`;
const PAY = gql`mutation PayDigitisationOrder($number: String!) { payDigitisationOrder(number: $number) { number checkoutUrl } }`;

// The steps come with the order (they differ with the customer's own carrier).
const STEP_LABELS: Record<string, string> = {
  PAID: 'Paid',
  LABEL_READY: 'Label ready',
  AWAITING_PARCEL: 'Send your parcel',
  IN_TRANSIT: 'On the way',
  RECEIVED: 'Arrived',
  IN_PROGRESS: 'Digitising',
  FILES_READY: 'Ready to listen',
  COMPLETED: 'Completed',
};
const DEFAULT_STEPS = ['PAID', 'LABEL_READY', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'FILES_READY', 'COMPLETED'];
// Orders from before drop-off shipping have PICKUP_BOOKED in that place.
const ORDER_RANK = ['PENDING_PAYMENT', 'PAID', 'LABEL_READY', 'AWAITING_PARCEL', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'QUALITY_CHECK', 'FILES_READY', 'RETURN_SHIPPED', 'COMPLETED'];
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
  const { data: session, status } = useSession();
  const isAdmin = hasRole((session as any)?.roles, 'ADMIN');
  const number = params.number;
  const sessionId = search.get('session_id');
  const { data, loading, error, refetch } = useQuery(GET_ORDER, { variables: { number }, skip: status !== 'authenticated', fetchPolicy: 'cache-and-network' });
  const [reconcile] = useMutation(RECONCILE);
  const [cancel, { loading: cancelling }] = useMutation(CANCEL);
  const [pay, { loading: paying }] = useMutation(PAY);
  const [retryShipping, { loading: retrying }] = useMutation(RETRY_SHIPPING);
  const [buyReturn, { loading: buyingReturn }] = useMutation(RETURN_LABEL);
  const [reportShipment, { loading: reporting }] = useMutation(REPORT_SHIPMENT);
  const [uploadReturnLabel, { loading: uploadingLabel }] = useMutation(UPLOAD_RETURN_LABEL);
  const [handOver, { loading: handingOver }] = useMutation(HAND_OVER);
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

  const rank = ORDER_RANK.indexOf(order.status === 'PICKUP_BOOKED' ? 'LABEL_READY' : order.status);
  const closed = ['CANCELLED', 'REFUNDED'].includes(order.status);
  const payment = search.get('payment');
  const steps = (order.steps?.length ? order.steps : DEFAULT_STEPS).map((status: string) => ({ status, label: STEP_LABELS[status] ?? status }));
  const ownLabel = order.returnMethod === 'OWN_LABEL';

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

  async function adminAction(run: () => Promise<unknown>, done: string) {
    setMessage(null);
    try {
      await run();
      setMessage({ ok: true, text: done });
    } catch (e: any) {
      setMessage({ ok: false, text: e?.graphQLErrors?.[0]?.message ?? e?.message ?? 'That did not work.' });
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
        <Link href="/library?tab=orders" className="mb-4 flex w-fit items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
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
            {steps.map((step: { status: string; label: string }) => {
              const stepRank = ORDER_RANK.indexOf(step.status);
              const done = rank >= stepRank;
              const current = step.status === [...steps].reverse().find((s) => ORDER_RANK.indexOf(s.status) <= rank)?.status;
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
            {order.recordings.length > 0 && (
              <section className="card border-primary-200 p-5" data-testid="order-recordings">
                <h2 className="flex items-center gap-2 text-lg font-semibold text-ink">
                  <Headphones className="h-5 w-5 text-primary-600" /> Your recordings are ready
                </h2>
                <p className="mt-1 text-sm text-muted">
                  {order.recordings.length} recording{order.recordings.length === 1 ? '' : 's'}, private in your Library - only you can play them.
                </p>
                <div className="mt-4 flex flex-wrap gap-3">
                  <Link href={`/library?view=mine&order=${encodeURIComponent(order.number)}`} className="btn-primary inline-flex items-center gap-2" data-testid="order-listen">
                    <Headphones className="h-4 w-4" /> Listen now
                  </Link>
                  {order.zipUrl && (
                    <a href={order.zipUrl} className="btn-secondary inline-flex items-center gap-2">
                      <Download className="h-4 w-4" /> Download all (ZIP)
                    </a>
                  )}
                </div>
                <ul className="mt-4 divide-y divide-gray-100 border-t border-gray-100 text-sm">
                  {order.recordings.map((recording: any) => (
                    <li key={recording.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
                      <Link href={`/library/${recording.id}`} className="font-medium text-gray-800 hover:text-primary-700">{recording.title}</Link>
                      <Link
                        href={`/support/new?order=${encodeURIComponent(order.number)}&type=QUALITY&item=${encodeURIComponent(recording.id)}`}
                        className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-primary-700"
                      >
                        <LifeBuoy className="h-3.5 w-3.5" /> Report a problem
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            )}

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
            <SendToCard order={order} reporting={reporting} report={(carrier, trackingNumber) => reportShipment({ variables: { number: order.number, carrier: carrier || null, trackingNumber: trackingNumber || null } })} />
            <ReturnLabelCard
              order={order}
              uploading={uploadingLabel}
              upload={(file, carrier, trackingNumber) => uploadReturnLabel({ variables: { number: order.number, file, carrier: carrier || null, trackingNumber: trackingNumber || null } })}
            />
            {order.shipments.length > 0 && (
              <section className="card space-y-4 p-5" data-testid="order-shipments">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-ink"><Truck className="h-4 w-4 text-primary-600" /> Shipping</h3>
                {order.shipments.map((shipment: any) => (
                  <div key={shipment.id} className="space-y-1 text-sm">
                    <p className="font-medium text-gray-800">{shipment.direction === 'INBOUND' ? 'Your parcel to our studio' : 'Return of your originals'}</p>
                    <p className="text-gray-700">{shipment.label} · <span className={shipment.status === 'EXCEPTION' || shipment.status === 'RETURNED' ? 'text-red-700' : ''}>{shipment.statusLabel}</span></p>
                    {shipment.trackingCode && (
                      <p className="text-xs text-muted">
                        Tracking {shipment.trackingCode}
                        {shipment.trackingUrl && <> · <a href={shipment.trackingUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-primary-700 hover:underline">follow <ExternalLink className="h-3 w-3" /></a></>}
                      </p>
                    )}
                    {shipment.labelUrl && (shipment.direction === 'INBOUND' ? ['LABEL_PURCHASED', 'PICKUP_BOOKED'].includes(shipment.status) : isAdmin) && (
                      <a href={shipment.labelUrl} target="_blank" rel="noreferrer" className="btn-secondary mt-1 inline-flex items-center gap-2" data-testid={`label-${shipment.direction}`}>
                        <Printer className="h-4 w-4" /> Print shipping label
                      </a>
                    )}
                    {(shipment.forms ?? []).map((form: any) => (
                      <a key={form.url} href={form.url} target="_blank" rel="noreferrer" className="btn-secondary mt-1 inline-flex items-center gap-2">
                        <Printer className="h-4 w-4" /> Print {String(form.type).replace(/_/g, ' ')} (customs)
                      </a>
                    ))}
                    {shipment.direction === 'INBOUND' && ['LABEL_PURCHASED', 'PICKUP_BOOKED'].includes(shipment.status) && (
                      <p className="text-xs text-muted">
                        {`Stick the label on the outside of the box${(shipment.forms ?? []).length ? ' and put the customs papers in a pouch on it' : ''}, then hand the parcel in at a ${shipment.dropOff?.carrierName ?? 'carrier'} drop-off point.`}
                        {shipment.dropOff?.url && (
                          <> <a href={shipment.dropOff.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-primary-700 hover:underline">Find a drop-off point <ExternalLink className="h-3 w-3" /></a></>
                        )}
                      </p>
                    )}
                  </div>
                ))}
              </section>
            )}
            {isAdmin && (order.shippingError || ['PAID', 'ON_HOLD'].includes(order.status) || (order.originalsChoice === 'RETURN' && ['RECEIVED', 'IN_PROGRESS', 'QUALITY_CHECK', 'FILES_READY'].includes(order.status))) && (
              <section className="card space-y-3 border-amber-200 p-5" data-testid="admin-shipping">
                <h3 className="text-sm font-semibold text-ink">Admin: shipping</h3>
                {order.shippingError && (
                  <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">Label failed {order.shippingAttempts}× - {order.shippingError}</p>
                )}
                {['PAID', 'ON_HOLD'].includes(order.status) && order.paidAt && (
                  <>
                    <button type="button" disabled={retrying} onClick={() => adminAction(() => retryShipping({ variables: { number: order.number } }), order.deliveryMethod === 'OWN_CARRIER' ? 'Released - the order waits for the parcel.' : 'Label job ran - see the shipping card and the timeline.')} className="btn-secondary w-full">
                      {retrying ? 'Working…' : order.deliveryMethod === 'OWN_CARRIER' ? 'Release the hold' : 'Issue label again'}
                    </button>
                    {order.deliveryMethod !== 'OWN_CARRIER' && (
                      <button
                        type="button"
                        disabled={retrying}
                        onClick={() => {
                          const value = window.prompt('The carrier now charges more than quoted. Accept up to which amount, in the carrier currency (e.g. 12.90)? The lab pays the difference; the customer is not charged.');
                          const cents = Math.round(Number(String(value ?? '').replace(',', '.')) * 100);
                          if (cents > 0) adminAction(() => retryShipping({ variables: { number: order.number, approvedCostCents: cents } }), 'Label job ran with the approved cost.');
                        }}
                        className="btn-secondary w-full"
                      >
                        Accept a higher carrier price…
                      </button>
                    )}
                  </>
                )}
                {ownLabel && order.status === 'FILES_READY' && (
                  <>
                    {order.returnLabel?.url
                      ? <a href={order.returnLabel.url} target="_blank" rel="noreferrer" className="btn-secondary flex w-full items-center justify-center gap-2"><Printer className="h-4 w-4" /> Print the customer&rsquo;s label</a>
                      : <p className="text-xs text-amber-900">Waiting for the customer&rsquo;s return label.</p>}
                    <button
                      type="button"
                      disabled={handingOver || !order.returnLabel}
                      onClick={() => window.confirm('Mark the originals as handed to the customer\'s carrier? The order is then complete.') && adminAction(() => handOver({ variables: { number: order.number } }), 'Handed over - the order is complete.')}
                      className="btn-secondary w-full"
                    >
                      {handingOver ? 'Saving…' : 'Handed over on the customer\'s label'}
                    </button>
                  </>
                )}
                {!ownLabel && order.originalsChoice === 'RETURN' && ['RECEIVED', 'IN_PROGRESS', 'QUALITY_CHECK', 'FILES_READY'].includes(order.status) && !order.shipments.some((s: any) => s.direction === 'RETURN' && s.status !== 'CANCELLED') && (
                  <button
                    type="button"
                    disabled={buyingReturn}
                    onClick={() => window.confirm('Buy the return label and mark the originals as sent back?') && adminAction(() => buyReturn({ variables: { number: order.number } }), 'Return label bought - print it from the courier card.')}
                    className="btn-secondary w-full"
                  >
                    {buyingReturn ? 'Buying…' : 'Buy return label'}
                  </button>
                )}
              </section>
            )}
            {(order.canPay || order.canCancel) && (
              <section className="card space-y-3 p-5">
                {order.canPay && <button type="button" onClick={onPay} disabled={paying} className="btn-primary w-full">{paying ? 'Opening…' : `Pay ${formatMoney(order.totalCents, order.currency)} now`}</button>}
                {order.canCancel && (
                  <button type="button" onClick={onCancel} disabled={cancelling} className="btn-secondary w-full">
                    {order.status === 'PENDING_PAYMENT' ? 'Cancel order' : 'Cancel and refund'}
                  </button>
                )}
                {order.canCancel && order.status !== 'PENDING_PAYMENT' && <p className="text-xs text-muted">{order.deliveryMethod === 'OWN_CARRIER' ? 'Possible until you send your parcel.' : 'Possible until your shipping label is issued.'}</p>}
              </section>
            )}
            <section className="card space-y-4 p-5">
              <div>
                <h3 className="mb-1 text-sm font-semibold text-ink">Sent from</h3>
                <Address value={order.pickupAddress} />
              </div>
              <div>
                <h3 className="mb-1 text-sm font-semibold text-ink">Originals afterwards</h3>
                <p className="text-sm text-gray-700">{ORIGINALS[order.originalsChoice]}{ownLabel ? ' on your own prepaid label' : ''}</p>
                {order.originalsChoice === 'RETURN' && order.returnAddress && JSON.stringify(order.returnAddress) !== JSON.stringify(order.pickupAddress) && (
                  <div className="mt-2"><Address value={order.returnAddress} /></div>
                )}
              </div>
              {order.insured && <p className="text-sm text-gray-700">Insured for {formatMoney(order.declaredValueCents, order.currency)}.</p>}
            </section>
            <section className="card space-y-2 p-5" data-testid="order-help">
              <h3 className="text-sm font-semibold text-ink">A problem with this order?</h3>
              <ul className="space-y-1 text-sm">
                {[['DELIVERY', 'Shipping or delivery'], ['QUALITY', 'Quality of a recording'], ['ORIGINALS', 'My originals'], ['BILLING', 'Payment or refund']].map(([type, label]) => (
                  <li key={type}><Link href={`/support/new?order=${order.number}&type=${type}`} className="text-primary-700 hover:underline">{label}</Link></li>
                ))}
              </ul>
            </section>
            {!closed && !order.sendTo?.length && rank >= 1 && rank <= ORDER_RANK.indexOf('LABEL_READY') && (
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
        <p className="mt-2">{order.pickupAddress?.name} · {order.itemCount} item{order.itemCount === 1 ? '' : 's'}</p>
        {order.sendTo?.length > 0 && (
          <div className="mt-6 w-fit border-2 border-black p-4 text-lg leading-snug">
            <p className="mb-1 text-xs uppercase">Send to</p>
            {order.sendTo.map((line: string) => <p key={line}>{line}</p>)}
          </div>
        )}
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
