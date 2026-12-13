'use client';

import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import { PoliciesSection, SITE_LEGAL_KINDS } from './digitisation/PoliciesSection';

// Admin > Legal pages: the site-wide terms of use (/terms) and privacy policy
// (/privacy). Same versioned editor as the digitisation documents: every
// draft and publish is in the change log, published versions are kept.
export function LegalPagesTab() {
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-ink">Legal pages</h2>
        <p className="mt-1 text-sm text-gray-600">
          The terms of use and the privacy policy shown in the site footer. To change one, save a new draft and publish it - published
          versions are kept for the record. Update these whenever a feature or rule they describe changes.
        </p>
        <p className="mt-2 flex flex-wrap gap-4 text-sm">
          <Link href="/terms" target="_blank" className="inline-flex items-center gap-1 text-primary-700 hover:underline">/terms <ExternalLink className="h-3 w-3" /></Link>
          <Link href="/privacy" target="_blank" className="inline-flex items-center gap-1 text-primary-700 hover:underline">/privacy <ExternalLink className="h-3 w-3" /></Link>
        </p>
      </div>
      <PoliciesSection only={SITE_LEGAL_KINDS} />
    </div>
  );
}
