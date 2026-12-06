'use client';

import { useState } from 'react';
import { gql, useQuery } from '@apollo/client';
import { Section, errorText, when } from './shared';

const GET = gql`
  query AdminAuditLog($area: String, $limit: Int) {
    adminAuditLog(area: $area, limit: $limit) { id area action target before after createdAt actor }
  }
`;

const AREAS = [
  { value: 'digitisation', label: 'All digitisation' },
  { value: 'digitisation.prices', label: 'Prices' },
  { value: 'digitisation.settings', label: 'Service switch' },
  { value: 'digitisation.labs', label: 'Labs' },
  { value: 'digitisation.logistics', label: 'API keys' },
  { value: 'digitisation.policies', label: 'Documents' },
  { value: 'digitisation.rights', label: 'Rights' },
  { value: 'digitisation.emails', label: 'E-mails' },
  { value: '', label: 'Everything' },
];

function changes(before: string | null, after: string | null): string[] {
  const parse = (text: string | null) => {
    if (text == null) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  const a = parse(before);
  const b = parse(after);
  const isObject = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value);
  if (isObject(a) && isObject(b)) {
    return Object.keys({ ...a, ...b })
      .filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]))
      .map((key) => `${key}: ${JSON.stringify(a[key]) ?? '-'} → ${JSON.stringify(b[key]) ?? '-'}`);
  }
  if (a === undefined && b === undefined) return [];
  if (a === undefined) return [JSON.stringify(b)];
  if (b === undefined) return [`was ${JSON.stringify(a)}`];
  return [`${JSON.stringify(a)} → ${JSON.stringify(b)}`];
}

export function AuditLogSection() {
  const [area, setArea] = useState('digitisation');
  const { data, loading, error } = useQuery(GET, { variables: { area: area || null, limit: 200 }, fetchPolicy: 'cache-and-network' });
  const rows: any[] = data?.adminAuditLog ?? [];
  return (
    <Section
      title="Change log"
      intro="Every change made in the back office: who, when, and what changed. Entries cannot be edited or deleted. Secrets appear only as their last 4 characters."
      actions={
        <select value={area} onChange={(event) => setArea(event.target.value)} className="input w-auto py-1 text-sm" aria-label="Area">
          {AREAS.map((entry) => <option key={entry.value} value={entry.value}>{entry.label}</option>)}
        </select>
      }
    >
      {error && <p className="text-sm text-red-700">{errorText(error, 'The log could not be loaded.')}</p>}
      {loading && !data && <p className="text-sm text-gray-500">Loading…</p>}
      <ul className="divide-y divide-gray-100 text-sm">
        {rows.map((row) => {
          const lines = changes(row.before, row.after);
          return (
            <li key={row.id} className="py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span>
                  <span className="font-medium">{row.actor}</span> · {row.area.replace('digitisation.', '')} · {row.action}
                  {row.target && <span className="text-gray-600"> · {row.target}</span>}
                </span>
                <span className="text-xs text-gray-500">{when(row.createdAt)}</span>
              </div>
              {lines.length > 0 && (
                <details className="mt-1">
                  <summary className="cursor-pointer text-xs text-primary-700">{lines.length} change{lines.length > 1 ? 's' : ''}</summary>
                  <ul className="mt-1 space-y-0.5 break-all font-mono text-xs text-gray-600">
                    {lines.slice(0, 40).map((line, index) => <li key={index}>{line}</li>)}
                  </ul>
                </details>
              )}
            </li>
          );
        })}
        {!loading && rows.length === 0 && <li className="py-2 text-gray-500">No changes recorded yet.</li>}
      </ul>
    </Section>
  );
}
