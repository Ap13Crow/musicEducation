'use client';

import { useState } from 'react';
import Link from 'next/link';
import { gql, useQuery } from '@apollo/client';
import { formatMoney } from '@/lib/digitisation';
import { Section, errorText, when } from './shared';

// Admin list of digitisation orders (slice 3). Shipping problems (slice 4)
// are flagged here; label/pickup retries and return labels are on the
// order page. The lab workflow is added in slice 5.

const GET = gql`
  query AdminDigitisationOrders($status: String) {
    adminDigitisationOrders(status: $status, limit: 200) {
      id number status statusLabel currency totalCents itemCount labCode country pickupDate createdAt shippingError shippingAttempts
      customer { email name }
    }
  }
`;

const FILTERS = ['', 'PENDING_PAYMENT', 'PAID', 'ON_HOLD', 'LABEL_READY', 'AWAITING_PARCEL', 'PICKUP_BOOKED', 'IN_TRANSIT', 'RECEIVED', 'IN_PROGRESS', 'FILES_READY', 'RETURN_SHIPPED', 'COMPLETED', 'CANCELLED', 'REFUNDED'];

export function OrdersSection() {
  const [status, setStatus] = useState('');
  const { data, loading, error } = useQuery(GET, { variables: { status: status || null }, fetchPolicy: 'cache-and-network', pollInterval: 60_000 });
  const orders: any[] = data?.adminDigitisationOrders ?? [];
  return (
    <Section
      title="Orders"
      intro="Every digitisation order, newest first. Open one to see its full timeline, including internal notes."
      actions={
        <select value={status} onChange={(event) => setStatus(event.target.value)} className="input w-auto py-1 text-sm" aria-label="Status">
          {FILTERS.map((value) => <option key={value} value={value}>{value ? value.replace(/_/g, ' ').toLowerCase() : 'All statuses'}</option>)}
        </select>
      }
    >
      {error && <p className="text-sm text-red-700">{errorText(error, 'The orders could not be loaded.')}</p>}
      {loading && !data && <p className="text-sm text-gray-500">Loading…</p>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[44rem] text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs uppercase tracking-wide text-gray-500">
              <th className="py-2 pr-3">Order</th><th className="pr-3">Customer</th><th className="pr-3">Status</th><th className="pr-3">Items</th><th className="pr-3">Pickup</th><th className="text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.id} className="border-b border-gray-100">
                <td className="py-2 pr-3">
                  <Link href={`/library/digitise/orders/${order.number}`} className="font-medium text-primary-700 hover:underline">{order.number}</Link>
                  <span className="block text-xs text-gray-500">{when(order.createdAt)} · {order.country} → lab {order.labCode}</span>
                </td>
                <td className="pr-3">{order.customer?.name ?? order.customer?.email}<span className="block text-xs text-gray-500">{order.customer?.email}</span></td>
                <td className="pr-3"><span className={`rounded-full px-2 py-0.5 text-xs font-medium ${order.status === 'ON_HOLD' ? 'bg-amber-100 text-amber-900' : order.status === 'PAID' ? 'bg-green-50 text-green-800' : 'bg-gray-100 text-gray-700'}`}>{order.statusLabel}</span>{order.shippingError && <span className="mt-1 block text-xs text-red-700" title={order.shippingError}>Pickup booking failed ({order.shippingAttempts}×)</span>}</td>
                <td className="pr-3 tabular-nums">{order.itemCount}</td>
                <td className="pr-3">{order.pickupDate ?? 'drop-off'}</td>
                <td className="text-right tabular-nums">{formatMoney(order.totalCents, order.currency)}</td>
              </tr>
            ))}
            {!loading && orders.length === 0 && <tr><td colSpan={6} className="py-3 text-gray-500">No orders.</td></tr>}
          </tbody>
        </table>
      </div>
    </Section>
  );
}
