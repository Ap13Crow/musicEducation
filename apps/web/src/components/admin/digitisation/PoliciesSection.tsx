'use client';

import { useEffect, useMemo, useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { CheckCircle2, Clock, FileText, FilePlus2, AlertTriangle } from 'lucide-react';
import { MiniMarkdown, lineDiff } from '@/components/MiniMarkdown';
import { uploadFileToStorage } from '@/lib/upload';
import { Field, Message, Section, errorText, when } from './shared';

const POLICY_FIELDS = 'id kind kindLabel version title format body fileName fileUrl effectiveAt publishedAt createdAt createdBy';

const GET_KINDS = gql`
  query PolicyDocumentKinds {
    policyDocumentKinds { kind label required currentId upcomingId versions { ${POLICY_FIELDS} } }
  }
`;
const SAVE_DRAFT = gql`mutation SavePolicyDraft($input: PolicyDraftInput!) { savePolicyDraft(input: $input) { ${POLICY_FIELDS} } }`;
const PUBLISH = gql`mutation PublishPolicyDocument($id: ID!, $effectiveAt: DateTime) { publishPolicyDocument(id: $id, effectiveAt: $effectiveAt) { id } }`;
const DELETE_DRAFT = gql`mutation DeletePolicyDraft($id: ID!) { deletePolicyDraft(id: $id) }`;
const REQUEST_UPLOAD = gql`
  mutation RequestPolicyUpload($filename: String!, $contentType: String!) {
    requestUploadUrl(purpose: POLICY_DOCUMENT, filename: $filename, contentType: $contentType) { uploadUrl fileUrl }
  }
`;

const toLocalInput = (iso: string) => {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

// The site-wide legal pages, edited under Admin > Legal pages.
export const SITE_LEGAL_KINDS = ['PLATFORM_TERMS', 'PRIVACY_POLICY'];

// `only`: the document kinds to edit here. Without it, every kind except the
// site-wide legal pages. Retired kinds without any version are not shown.
export function PoliciesSection({ only }: { only?: string[] } = {}) {
  const { data, loading, error, refetch } = useQuery(GET_KINDS, { fetchPolicy: 'cache-and-network' });
  const kinds: any[] = (data?.policyDocumentKinds ?? []).filter((entry: any) =>
    (only ? only.includes(entry.kind) : !SITE_LEGAL_KINDS.includes(entry.kind)) && (entry.kind !== 'CH_PILOT_TERMS' || entry.versions.length > 0),
  );
  const [selected, setSelected] = useState<string | null>(null);
  const kind = kinds.find((entry) => entry.kind === selected) ?? kinds[0];

  if (error) return <p className="text-sm text-red-700">{errorText(error, 'The documents could not be loaded.')}</p>;
  if (loading && !data) return <p className="text-sm text-gray-500">Loading…</p>;

  const missingRequired = kinds.filter((entry) => entry.required && !entry.currentId);
  return (
    <div className="space-y-6">
      {missingRequired.length > 0 && (
        <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          Before checkout opens, publish: {missingRequired.map((entry) => entry.label).join(', ')}. Customers accept these at checkout and each order records the versions accepted.
        </p>
      )}
      <div className="space-y-6">
        <nav className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3" aria-label="Documents">
          {kinds.map((entry) => {
            const current = entry.versions.find((doc: any) => doc.id === entry.currentId);
            const drafts = entry.versions.filter((doc: any) => !doc.publishedAt).length;
            return (
              <button
                key={entry.kind}
                type="button"
                onClick={() => setSelected(entry.kind)}
                className={`w-full rounded-lg border px-3 py-2 text-left text-sm ${kind?.kind === entry.kind ? 'border-primary-300 bg-primary-50 text-primary-800' : 'border-gray-200 bg-white hover:bg-gray-50'}`}
              >
                <span className="block font-medium">{entry.label}</span>
                <span className="text-xs text-gray-500">
                  {current ? `v${current.version} in force` : entry.required ? 'required - not published' : 'not published'}
                  {drafts > 0 && ` · ${drafts} draft${drafts > 1 ? 's' : ''}`}
                  {entry.upcomingId && ' · change scheduled'}
                </span>
              </button>
            );
          })}
        </nav>
        {kind && <KindEditor key={kind.kind} kind={kind} onChange={refetch} />}
      </div>
    </div>
  );
}

function KindEditor({ kind, onChange }: { kind: any; onChange: () => void }) {
  const current = kind.versions.find((doc: any) => doc.id === kind.currentId) ?? null;
  const drafts = kind.versions.filter((doc: any) => !doc.publishedAt);
  const [editing, setEditing] = useState<any>(drafts[0] ?? null);
  useEffect(() => {
    if (editing?.id) setEditing(kind.versions.find((doc: any) => doc.id === editing.id) ?? drafts[0] ?? null);
  }, [kind]); // eslint-disable-line react-hooks/exhaustive-deps

  const newDraft = () =>
    setEditing({
      id: null,
      kind: kind.kind,
      title: current?.title ?? kind.label,
      format: current?.format ?? 'MARKDOWN',
      body: current?.body ?? `# ${kind.label}\n\n`,
      effectiveAt: new Date().toISOString(),
    });

  return (
    <div className="space-y-6">
      <Section
        title={kind.label}
        intro={current ? <>Version {current.version} is in force since {when(current.effectiveAt)}.</> : 'No version published yet.'}
        actions={
          <button type="button" onClick={newDraft} className="btn-secondary inline-flex items-center gap-1.5">
            <FilePlus2 className="h-4 w-4" /> New version
          </button>
        }
      >
        <ul className="divide-y divide-gray-100 text-sm">
          {kind.versions.map((doc: any) => (
            <li key={doc.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-gray-400" />
                <span className="font-medium">v{doc.version}</span> {doc.title}
                <span className="text-xs text-gray-500">{doc.format === 'PDF' ? `PDF${doc.fileName ? ` · ${doc.fileName}` : ''}` : 'Markdown'}</span>
              </span>
              <span className="flex items-center gap-3 text-xs">
                {doc.id === kind.currentId && <span className="inline-flex items-center gap-1 rounded-full bg-green-50 px-2 py-0.5 font-medium text-green-700"><CheckCircle2 className="h-3 w-3" /> in force</span>}
                {doc.id === kind.upcomingId && <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 font-medium text-blue-700"><Clock className="h-3 w-3" /> from {when(doc.effectiveAt)}</span>}
                {!doc.publishedAt && <span className="rounded-full bg-amber-50 px-2 py-0.5 font-medium text-amber-800">draft</span>}
                <span className="text-gray-500">{doc.createdBy ?? ''} {when(doc.publishedAt ?? doc.createdAt)}</span>
                {doc.fileUrl && <a href={doc.fileUrl} target="_blank" rel="noopener noreferrer" className="text-primary-700 hover:underline">PDF</a>}
                {!doc.publishedAt ? (
                  <button type="button" onClick={() => setEditing(doc)} className="text-primary-700 hover:underline">Edit</button>
                ) : doc.format === 'MARKDOWN' ? (
                  <button type="button" onClick={() => setEditing({ ...doc, readOnly: true })} className="text-primary-700 hover:underline">View</button>
                ) : null}
              </span>
            </li>
          ))}
          {kind.versions.length === 0 && <li className="py-2 text-gray-500">Nothing yet - start with &ldquo;New version&rdquo;.</li>}
        </ul>
      </Section>
      {editing && <DraftEditor key={editing.id ?? 'new'} draft={editing} current={current} onDone={(next) => { setEditing(next); onChange(); }} />}
    </div>
  );
}

function DraftEditor({ draft, current, onDone }: { draft: any; current: any; onDone: (next: any) => void }) {
  const [saveDraft, { loading: saving }] = useMutation(SAVE_DRAFT);
  const [publish, { loading: publishing }] = useMutation(PUBLISH);
  const [remove] = useMutation(DELETE_DRAFT);
  const [requestUpload] = useMutation(REQUEST_UPLOAD);
  const [title, setTitle] = useState(draft.title ?? '');
  const [format, setFormat] = useState<string>(draft.format ?? 'MARKDOWN');
  const [body, setBody] = useState<string>(draft.body ?? '');
  const [effectiveAt, setEffectiveAt] = useState(toLocalInput(draft.effectiveAt ?? new Date().toISOString()));
  const [file, setFile] = useState<File | null>(null);
  const [view, setView] = useState<'write' | 'preview' | 'changes'>('write');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const readOnly = Boolean(draft.readOnly);

  const diff = useMemo(() => (current?.format === 'MARKDOWN' && format === 'MARKDOWN' ? lineDiff(current.body ?? '', body) : null), [current, body, format]);
  const changedLines = diff?.filter((line) => line.kind !== 'same').length ?? 0;

  async function onSave(): Promise<any | null> {
    setMessage(null);
    try {
      let fileUrl: string | undefined;
      if (format === 'PDF' && file) {
        if (file.type !== 'application/pdf') throw new Error('Choose a PDF file.');
        fileUrl = await uploadFileToStorage(async (filename, contentType) => {
          const { data } = await requestUpload({ variables: { filename, contentType } });
          return data.requestUploadUrl;
        }, file);
      }
      const { data } = await saveDraft({
        variables: {
          input: {
            id: draft.id ?? undefined,
            kind: draft.kind,
            title,
            format,
            body: format === 'MARKDOWN' ? body : undefined,
            fileUrl,
            fileName: file?.name,
            effectiveAt: new Date(effectiveAt).toISOString(),
          },
        },
      });
      setFile(null);
      setMessage({ ok: true, text: 'Draft saved.' });
      return data.savePolicyDraft;
    } catch (e) {
      setMessage({ ok: false, text: errorText(e, 'Could not save the draft.') });
      return null;
    }
  }

  async function onPublish() {
    const saved = await onSave();
    if (!saved) return;
    const at = new Date(effectiveAt);
    const future = at.getTime() > Date.now() + 60_000;
    if (!window.confirm(future ? `Publish version ${saved.version}? It takes over on ${at.toLocaleString()}.` : `Publish version ${saved.version} now? Customers see it immediately; it can no longer be changed.`)) {
      onDone(saved);
      return;
    }
    try {
      await publish({ variables: { id: saved.id, effectiveAt: at.toISOString() } });
      setMessage({ ok: true, text: 'Published.' });
      onDone(null);
    } catch (e) {
      setMessage({ ok: false, text: errorText(e, 'Could not publish.') });
    }
  }

  async function onDelete() {
    if (!draft.id || !window.confirm('Delete this draft?')) return;
    await remove({ variables: { id: draft.id } });
    onDone(null);
  }

  return (
    <Section
      title={readOnly ? `Version ${draft.version} (published)` : draft.id ? `Draft - version ${draft.version}` : 'New draft'}
      actions={<button type="button" onClick={() => onDone(null)} className="text-sm text-gray-500 hover:underline">Close</button>}
    >
      {readOnly ? (
        <div className="max-w-3xl rounded-lg border border-gray-100 p-4"><MiniMarkdown source={draft.body ?? ''} /></div>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Title" className="md:col-span-2"><input value={title} onChange={(event) => setTitle(event.target.value)} className="input w-full" /></Field>
            <Field label="Format">
              <select value={format} onChange={(event) => setFormat(event.target.value)} className="input w-full">
                <option value="MARKDOWN">Text (Markdown)</option>
                <option value="PDF">PDF upload</option>
              </select>
            </Field>
            <Field label="In force from"><input type="datetime-local" value={effectiveAt} onChange={(event) => setEffectiveAt(event.target.value)} className="input w-full" /></Field>
          </div>

          {format === 'PDF' ? (
            <div className="mt-4 space-y-2 text-sm">
              {draft.fileUrl && !file && (
                <p>Current file: <a href={draft.fileUrl} target="_blank" rel="noopener noreferrer" className="text-primary-700 hover:underline">{draft.fileName ?? 'PDF'}</a></p>
              )}
              <input type="file" accept="application/pdf" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
              <p className="text-xs text-gray-500">PDF, at most 20 MB.</p>
            </div>
          ) : (
            <div className="mt-4">
              <div className="mb-2 flex gap-1 border-b border-gray-200 text-sm" role="tablist">
                {([['write', 'Write'], ['preview', 'Preview'], ...(diff ? [['changes', `Changes vs v${current.version} (${changedLines})`]] : [])] as Array<[typeof view, string]>).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={view === id}
                    onClick={() => setView(id)}
                    className={`-mb-px border-b-2 px-3 py-1.5 ${view === id ? 'border-primary-600 font-semibold text-primary-700' : 'border-transparent text-gray-500 hover:text-gray-800'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {view === 'write' ? (
                <>
                  <textarea value={body} onChange={(event) => setBody(event.target.value)} rows={24} className="input w-full font-mono text-sm" spellCheck aria-label="Text" />
                  <p className="mt-1 text-xs text-gray-500"># Heading, ## Subheading, - list, 1. list, **bold**, *italic*, [link](https://…)</p>
                </>
              ) : view === 'changes' && diff ? (
                <pre className="max-h-[40rem] overflow-y-auto whitespace-pre-wrap rounded-lg border border-gray-200 p-4 font-mono text-xs leading-relaxed">
                  {diff.map((line, index) => (
                    <div key={index} className={line.kind === 'added' ? 'bg-green-50 text-green-800' : line.kind === 'removed' ? 'bg-red-50 text-red-800 line-through' : 'text-gray-500'}>
                      {line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '− ' : '  '}{line.text || ' '}
                    </div>
                  ))}
                </pre>
              ) : (
                <div className="max-h-[40rem] overflow-y-auto rounded-lg border border-gray-200 p-6"><MiniMarkdown source={body} /></div>
              )}
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button type="button" onClick={async () => { const saved = await onSave(); if (saved) onDone(saved); }} disabled={saving} className="btn-secondary">{saving ? 'Saving…' : 'Save draft'}</button>
            <button type="button" onClick={onPublish} disabled={saving || publishing} className="btn-primary">Publish</button>
            {draft.id && <button type="button" onClick={onDelete} className="text-sm text-red-700 hover:underline">Delete draft</button>}
            <Message message={message} />
          </div>
          <p className="mt-2 text-xs text-gray-500">Published versions are kept unchanged, so every order can show exactly what the customer accepted.</p>
        </>
      )}
    </Section>
  );
}
