'use client';

import Link from 'next/link';
import { gql, useQuery } from '@apollo/client';
import { signIn, useSession } from 'next-auth/react';
import { ArrowLeft, ChevronRight, Package } from 'lucide-react';
import { formatMoney } from '@/lib/digitisation';

// The customer's digitisation orders.

const GET_ORDERS = gql`
  query MyDigitisationOrders {
    myDigitisationOrders { id number status statusLabel currency totalCents itemCount createdAt pickupDate }
  }
`;

export default function DigitisationOrdersPage() {
  const { status } = useSession();
  const { data, loading, error } = useQuery(GET_ORDERS, { skip: status !== 'authenticated', fetchPolicy: 'cache-and-network' });
  const orders: any[] = data?.myDigitisationOrders ?? [];

  return (
    <main className="mx-auto box-content max-w-4xl px-6 py-10">
      <Link href="/library/digitise" className="mb-4 flex w-fit items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
        <ArrowLeft className="h-4 w-4" /> Digitisation service
      </Link>
      <h1 className="mb-6 text-3xl font-bold text-ink">My digitisation orders</h1>
      {status === 'unauthenticated' ? (
        <button type="button" onClick={() => signIn('keycloak', { callbackUrl: '/library/digitise/orders' })} className="btn-primary">Sign in to see your orders</button>
      ) : error ? (
        <p className="text-gray-600">Your orders can&rsquo;t be loaded right now.</p>
      ) : loading && !data ? (
        <p className="text-gray-500">Loading…</p>
      ) : orders.length === 0 ? (
        <div className="card p-8 text-center">
          <Package className="mx-auto mb-3 h-10 w-10 text-gray-300" />
          <p className="text-muted">No orders yet.</p>
          <Link href="/library/digitise" className="btn-primary mt-4">Digitise your recordings</Link>
        </div>
      ) : (
        <ul className="card divide-y divide-gray-100">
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
      )}
    </main>
  );
}
