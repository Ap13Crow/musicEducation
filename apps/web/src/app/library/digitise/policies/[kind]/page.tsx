'use client';

import { useParams } from 'next/navigation';
import { PolicyDocumentView } from '@/components/legal/PolicyDocumentView';
import { policyKindFromSlug } from '@/lib/digitisation';

// One customer-facing document of the digitisation service (terms, packing
// guide, ...), in the version in force today.
export default function DigitisationPolicyPage() {
  const params = useParams<{ kind: string }>();
  return <PolicyDocumentView kind={policyKindFromSlug(params.kind)} back={{ href: '/library/digitise', label: 'Digitisation service' }} />;
}
