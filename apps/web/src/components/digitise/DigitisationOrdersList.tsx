'use client';

import Link from 'next/link';
import { gql, useQuery } from '@apollo/client';
import { signIn, useSession } from 'next-auth/react';
import { ChevronRight, Package } from 'lucide-react';
import { formatMoney } from '@/lib/digitisation';

// The customer's digitisation orders - the "My orders" tab of /library and
// the standalone page /library/digitise/orders.

const GET_ORDERS = gql`
  query MyDigitisationOrders {
    myDigitisationOrders { id number status statusLabel currency totalCents itemCount createdAt pickupDate }
  }
`;

export function DigitisationOrdersList({ callbackUrl = '/library?tab=orders', startHref = '/library?tab=digitise' }: { callbackUrl?: string; startHref?: string }) {
  const { status } = useSession();
  const { data, loading, error } = useQuery(GET_ORDERS, { skip: status !== 'authenticated', fetchPolicy: 'cache-and-network' });
  const orders: any[] = data?.myDigitisationOrders ?? [];

  if (status === 'unauthenticated') {
    return <button type="button" onClick={() => signIn('keycloak', { callbackUrl })} className="btn-primary">Sign in to see your orders</button>;
  }
  if (error) return <p className="text-gray-600">Your orders can&rsquo;t be loaded right now.</p>;
  if (loading && !data) return <p className="text-gray-500">Loading…</p>;
  if (orders.length === 0) {
    return (
      <div className="card p-8 text-center">
        <Package className="mx-auto mb-3 h-10 w-10 text-gray-300" />
        <p className="text-muted">No orders yet.</p>
        <Link href={startHref} className="btn-primary mt-4">Digitise your recordings</Link>
      </div>
    );
  }
  return (
    <ul className="card divide-y divide-gray-100" data-testid="digitisation-orders">
      {orders.map((order) => (
        <li key={order.id}>
          <Link href={`/library/digitise/orders/${order.number}`} className="flex items-center justify-between gap-4 px-5 py-4 hover:bg-gray-50">
            <span>
              <span className="block font-semibold text-ink">{order.number}</span>
              <span className="text-sm text-muted">
                {new Date(order.createdAt).toLocaleDateString()} · {order.itemCount} item{order.itemCount === 1 ? '' : 's'} · {formatMoney(order.totalCents, order.currency)}
              </span>
            </span>
            <span className="flex items-center gap-2 text-sm">
              <span className="rounded-full bg-primary-50 px-2.5 py-0.5 font-medium text-primary-800">{order.statusLabel}</span>
              <ChevronRight className="h-4 w-4 text-gray-400" />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
