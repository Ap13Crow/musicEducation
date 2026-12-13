'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { gql, useQuery } from '@apollo/client';
import { ArrowLeft, Download, FileText } from 'lucide-react';
import { MiniMarkdown } from '@/components/MiniMarkdown';
import { policyKindFromSlug } from '@/lib/digitisation';

// One customer-facing document of the digitisation service (terms, packing
// guide, ...), in the version in force today. Edited in Admin > Digitisation
// > Policies & documents.

const GET_POLICY = gql`
  query DigitisationPolicy($kind: String!) {
    digitisationPolicy(kind: $kind) { id kind kindLabel version title format body fileName fileUrl effectiveAt }
  }
`;

export default function DigitisationPolicyPage() {
  const params = useParams<{ kind: string }>();
  const kind = policyKindFromSlug(params.kind);
  const { data, loading, error } = useQuery(GET_POLICY, { variables: { kind }, skip: !kind });
  const doc = data?.digitisationPolicy;

  return (
    <main className="mx-auto box-content max-w-3xl px-6 py-10">
      <Link href="/library/digitise" className="mb-6 flex w-fit items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
        <ArrowLeft className="h-4 w-4" /> Digitisation service
      </Link>
      {loading ? (
        <p className="text-gray-500">Loading…</p>
      ) : error ? (
        <p className="text-gray-600">This document can&rsquo;t be loaded right now. Please try again shortly.</p>
      ) : !doc ? (
        <p className="text-gray-600">This document is not available yet.</p>
      ) : (
        <article>
          <h1 className="text-3xl font-bold text-ink">{doc.title}</h1>
          <p className="mt-2 text-sm text-muted">
            Version {doc.version}, in force since {new Date(doc.effectiveAt).toLocaleDateString(undefined, { dateStyle: 'long' })}.
          </p>
          {doc.format === 'PDF' && doc.fileUrl ? (
            <div className="mt-6 space-y-4">
              <a href={doc.fileUrl} target="_blank" rel="noopener noreferrer" className="btn-primary inline-flex items-center gap-2">
                <Download className="h-4 w-4" /> Open {doc.fileName ?? 'the PDF'}
              </a>
              <object data={doc.fileUrl} type="application/pdf" className="hidden h-[80vh] w-full rounded-lg border border-gray-200 md:block" aria-label={doc.title}>
                <p className="flex items-center gap-2 text-sm text-muted"><FileText className="h-4 w-4" /> Your browser cannot show the PDF here - use the button above.</p>
              </object>
            </div>
          ) : (
            <MiniMarkdown source={doc.body ?? ''} className="mt-4" />
          )}
          <p className="mt-10 border-t border-gray-200 pt-4 text-xs text-muted">
            MyMusic.Coach is a brand of Bruneau Music &amp; Media Group LLC (Texas, US), the seller of every order. Payments and shipping are currently handled for it by Apollon Care AG (ACS) in Switzerland.
          </p>
        </article>
      )}
    </main>
  );
}
