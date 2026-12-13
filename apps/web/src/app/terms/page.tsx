'use client';

import { PolicyDocumentView } from '@/components/legal/PolicyDocumentView';

// The platform's terms of use: the published PLATFORM_TERMS document,
// edited and versioned in Admin > Digitisation > Documents.
export default function TermsPage() {
  return <PolicyDocumentView kind="PLATFORM_TERMS" missing="Our terms of use are being updated. Please check back shortly." />;
}
