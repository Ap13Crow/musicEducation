'use client';

import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { Field, Message, Section, errorText } from './shared';

const TEMPLATE_FIELDS = 'kind label placeholders subject intro isDefault defaultSubject defaultIntro';
const GET = gql`query DigitisationEmailTemplates { digitisationEmailTemplates { ${TEMPLATE_FIELDS} } }`;
const SAVE = gql`mutation UpdateDigitisationEmailTemplate($kind: String!, $subject: String!, $intro: String!) { updateDigitisationEmailTemplate(kind: $kind, subject: $subject, intro: $intro) { ${TEMPLATE_FIELDS} } }`;
const RESET = gql`mutation ResetDigitisationEmailTemplate($kind: String!) { resetDigitisationEmailTemplate(kind: $kind) { ${TEMPLATE_FIELDS} } }`;

const SAMPLE: Record<string, string> = {
  name: 'Ada', orderNumber: 'MMC-D-2027-0042', orderUrl: 'https://mymusic.coach/library/digitise/orders/MMC-D-2027-0042',
  total: '$487', pickupDate: 'Tue 12 Jan', carrier: 'DHL Express', trackingUrl: 'https://dhl.com/track/123', dropOffUrl: 'https://locator.dhl.com/?postal=10115',
  itemCount: '9', libraryUrl: 'https://mymusic.coach/library?view=mine', decision: 'passed on for reuse',
  ticketNumber: 'MMC-S-2027-0007', ticketUrl: 'https://mymusic.coach/support/MMC-S-2027-0007', status: 'Waiting for you',
};
const render = (text: string) => text.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (_, name) => SAMPLE[name] ?? `{{${name}}}`);

export function EmailsSection() {
  const { data, loading, error, refetch } = useQuery(GET, { fetchPolicy: 'cache-and-network' });
  if (error) return <p className="text-sm text-red-700">{errorText(error, 'The e-mails could not be loaded.')}</p>;
  if (loading && !data) return <p className="text-sm text-gray-500">Loading…</p>;
  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">
        The subject and opening paragraph of each customer e-mail. Order details, links and the footer are added automatically. Use the placeholders listed under each e-mail; anything else is refused when saving.
      </p>
      {(data?.digitisationEmailTemplates ?? []).map((template: any) => (
        <TemplateEditor key={template.kind} template={template} onChange={refetch} />
      ))}
    </div>
  );
}

function TemplateEditor({ template, onChange }: { template: any; onChange: () => void }) {
  const [save, { loading: saving }] = useMutation(SAVE);
  const [reset] = useMutation(RESET);
  const [subject, setSubject] = useState(template.subject);
  const [intro, setIntro] = useState(template.intro);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const dirty = subject !== template.subject || intro !== template.intro;

  async function onSave() {
    setMessage(null);
    try {
      await save({ variables: { kind: template.kind, subject, intro } });
      setMessage({ ok: true, text: 'Saved.' });
      onChange();
    } catch (e) {
      setMessage({ ok: false, text: errorText(e, 'Could not save.') });
    }
  }
  async function onReset() {
    const { data } = await reset({ variables: { kind: template.kind } });
    setSubject(data.resetDigitisationEmailTemplate.subject);
    setIntro(data.resetDigitisationEmailTemplate.intro);
    setMessage({ ok: true, text: 'Back to the standard text.' });
    onChange();
  }

  return (
    <Section title={template.label} intro={template.isDefault ? 'Standard text' : 'Edited text'}>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-3">
          <Field label="Subject"><input value={subject} onChange={(event) => setSubject(event.target.value)} className="input w-full" /></Field>
          <Field label="Opening paragraph"><textarea value={intro} onChange={(event) => setIntro(event.target.value)} rows={4} className="input w-full" /></Field>
          <p className="flex flex-wrap gap-1 text-xs text-gray-500">
            Placeholders:
            {template.placeholders.map((name: string) => <code key={name} className="rounded bg-gray-100 px-1">{`{{${name}}}`}</code>)}
          </p>
        </div>
        <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm">
          <p className="text-xs uppercase tracking-wide text-gray-500">Example</p>
          <p className="mt-1 font-semibold text-gray-900">{render(subject)}</p>
          <p className="mt-3 whitespace-pre-wrap text-gray-700">{render(intro)}</p>
          <p className="mt-3 text-xs italic text-gray-400">… order details, links and footer follow.</p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" onClick={onSave} disabled={saving || !dirty} className="btn-primary">{saving ? 'Saving…' : 'Save'}</button>
        {!template.isDefault && <button type="button" onClick={onReset} className="text-sm text-gray-600 hover:underline">Restore standard text</button>}
        <Message message={message} />
      </div>
    </Section>
  );
}
