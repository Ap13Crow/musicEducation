'use client';

import { useEffect, useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { Field, Message, Section, errorText } from './shared';

const GET = gql`query DigitisationRightsSettings { digitisationRightsSettings { historicCutoffYear composerDeathYears commercialCdFromYear moderationRequired } }`;
const SAVE = gql`
  mutation UpdateDigitisationRightsSettings($input: DigitisationRightsSettingsInput!) {
    updateDigitisationRightsSettings(input: $input) { historicCutoffYear composerDeathYears commercialCdFromYear moderationRequired }
  }
`;

export function RightsSection() {
  const { data, loading, error, refetch } = useQuery(GET, { fetchPolicy: 'cache-and-network' });
  const [save, { loading: saving }] = useMutation(SAVE);
  const [form, setForm] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const settings = data?.digitisationRightsSettings;
  useEffect(() => {
    if (settings) setForm({ historicCutoffYear: String(settings.historicCutoffYear), composerDeathYears: String(settings.composerDeathYears), commercialCdFromYear: String(settings.commercialCdFromYear) });
  }, [settings]);

  if (error) return <p className="text-sm text-red-700">{errorText(error, 'The settings could not be loaded.')}</p>;
  if (loading && !data) return <p className="text-sm text-gray-500">Loading…</p>;
  const year = new Date().getFullYear();
  const effectiveCutoff = Math.min(year - 101, Number(form.historicCutoffYear) || 0);

  async function onSave() {
    setMessage(null);
    try {
      await save({ variables: { input: { historicCutoffYear: Number(form.historicCutoffYear), composerDeathYears: Number(form.composerDeathYears), commercialCdFromYear: Number(form.commercialCdFromYear), moderationRequired: true } } });
      setMessage({ ok: true, text: 'Saved.' });
      refetch();
    } catch (e) {
      setMessage({ ok: false, text: errorText(e, 'Could not save.') });
    }
  }

  return (
    <Section
      title="Copyright and public release"
      intro="Digitised recordings are private. A customer may ask to share one in the public Library only if it is their own recording, or if both the recording and the composition are out of copyright. These limits decide when a release can be requested; every request is then checked by an admin."
    >
      <div className="grid gap-4 md:grid-cols-3">
        <Field label="Recordings published up to" hint={`Also capped at ${year} − 101 (US law). Effective now: ${effectiveCutoff}. Shared with the Library's historic recordings.`}>
          <input value={form.historicCutoffYear ?? ''} inputMode="numeric" onChange={(event) => setForm({ ...form, historicCutoffYear: event.target.value })} className="input w-full" />
        </Field>
        <Field label="Composer died at least … years ago" hint="EU/UK/CH: 70 years after death, counted from the next 1 January.">
          <input value={form.composerDeathYears ?? ''} inputMode="numeric" onChange={(event) => setForm({ ...form, composerDeathYears: event.target.value })} className="input w-full" />
        </Field>
        <Field label="Commercial CDs from" hint="Only the customer's own recordings on a CD from this year on can be released.">
          <input value={form.commercialCdFromYear ?? ''} inputMode="numeric" onChange={(event) => setForm({ ...form, commercialCdFromYear: event.target.value })} className="input w-full" />
        </Field>
      </div>
      <label className="mt-4 flex items-center gap-2 text-sm text-gray-700">
        <input type="checkbox" checked disabled /> An admin approves every public release (always on)
      </label>
      <div className="mt-4 flex items-center gap-3">
        <button type="button" onClick={onSave} disabled={saving} className="btn-primary">{saving ? 'Saving…' : 'Save'}</button>
        <Message message={message} />
      </div>
    </Section>
  );
}
