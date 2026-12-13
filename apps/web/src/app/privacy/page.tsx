'use client';

import { PolicyDocumentView } from '@/components/legal/PolicyDocumentView';

// The platform's privacy policy: the published PRIVACY_POLICY document,
// edited and versioned in Admin > Digitisation > Documents.
export default function PrivacyPage() {
  return <PolicyDocumentView kind="PRIVACY_POLICY" missing="Our privacy policy is being updated. Please check back shortly." />;
}
