'use client';

import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { DigitisationOrdersList } from '@/components/digitise/DigitisationOrdersList';

// Standalone page for direct links (e-mails); the Library shows the same
// list in its "My orders" tab.
export default function DigitisationOrdersPage() {
  return (
    <main className="mx-auto box-content max-w-4xl px-6 py-10">
      <Link href="/library?tab=orders" className="mb-4 flex w-fit items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
        <ArrowLeft className="h-4 w-4" /> Library
      </Link>
      <h1 className="mb-6 text-3xl font-bold text-ink">My digitisation orders</h1>
      <DigitisationOrdersList callbackUrl="/library/digitise/orders" />
    </main>
  );
}
