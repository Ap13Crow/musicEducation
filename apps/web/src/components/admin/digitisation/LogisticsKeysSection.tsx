'use client';

import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { AlertTriangle, CheckCircle2, KeyRound, XCircle } from 'lucide-react';
import { Field, Message, Section, errorText, when } from './shared';

const GET_PROVIDERS = gql`
  query LogisticsProviders {
    logisticsProviders {
      provider label activeMode encryptionConfigured environmentKeys webhookUrl
      credentials { provider mode last4 hasWebhookSecret lastTestedAt lastTestOk lastTestMessage updatedAt updatedBy }
    }
  }
`;
const SAVE = gql`
  mutation SaveIntegrationCredential($input: IntegrationCredentialInput!) {
    saveIntegrationCredential(input: $input) { provider mode last4 }
  }
`;
const DELETE = gql`mutation DeleteIntegrationCredential($provider: String!, $mode: String!) { deleteIntegrationCredential(provider: $provider, mode: $mode) }`;
const SET_MODE = gql`mutation SetLogisticsMode($provider: String!, $mode: String!) { setLogisticsMode(provider: $provider, mode: $mode) }`;
const TEST = gql`mutation TestIntegrationCredential($provider: String!, $mode: String!) { testIntegrationCredential(provider: $provider, mode: $mode) { ok message testedAt } }`;

export function LogisticsKeysSection() {
  const { data, loading, error, refetch } = useQuery(GET_PROVIDERS, { fetchPolicy: 'cache-and-network' });
  if (error) return <p className="text-sm text-red-700">{errorText(error, 'The providers could not be loaded.')}</p>;
  if (loading && !data) return <p className="text-sm text-gray-500">Loading…</p>;
  return (
    <div className="space-y-6">
      {(data?.logisticsProviders ?? []).map((provider: any) => (
        <ProviderCard key={provider.provider} provider={provider} onChange={refetch} />
      ))}
    </div>
  );
}

function ProviderCard({ provider, onChange }: { provider: any; onChange: () => void }) {
  const [setMode, { loading: switching }] = useMutation(SET_MODE);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const apiOrigin = typeof window === 'undefined' ? '' : window.location.origin;

  async function switchMode(mode: string) {
    if (mode === 'LIVE' && !window.confirm('Switch to LIVE? Real labels and pickups will be bought and charged to the account.')) return;
    setMessage(null);
    try {
      await setMode({ variables: { provider: provider.provider, mode } });
      onChange();
    } catch (e) {
      setMessage({ ok: false, text: errorText(e, 'Could not switch the mode.') });
    }
  }

  return (
    <Section
      title={provider.label}
      intro="Keys are encrypted before they are stored and are never shown again - only their last 4 characters. A key stored here takes precedence over the one in the server configuration."
      actions={
        <div className="inline-flex overflow-hidden rounded-lg border border-gray-300 text-sm" role="group" aria-label="Active mode">
          {['TEST', 'LIVE'].map((mode) => (
            <button
              key={mode}
              type="button"
              disabled={switching}
              onClick={() => provider.activeMode !== mode && switchMode(mode)}
              className={`px-3 py-1.5 font-medium ${provider.activeMode === mode ? (mode === 'LIVE' ? 'bg-red-600 text-white' : 'bg-primary-600 text-white') : 'bg-white text-gray-600 hover:bg-gray-50'}`}
            >
              {mode === 'TEST' ? 'Test mode' : 'Live mode'}
            </button>
          ))}
        </div>
      }
    >
      {!provider.encryptionConfigured && (
        <p className="mb-4 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          SETTINGS_ENCRYPTION_KEY is not set on the server, so keys cannot be stored here yet.
        </p>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        {['TEST', 'LIVE'].map((mode) => (
          <CredentialEditor
            key={mode}
            provider={provider}
            mode={mode}
            credential={provider.credentials.find((entry: any) => entry.mode === mode)}
            fromEnvironment={provider.environmentKeys.includes(mode)}
            onChange={onChange}
          />
        ))}
      </div>
      <p className="mt-4 text-xs text-gray-500">
        Tracking webhook for the EasyPost dashboard: <code className="rounded bg-gray-100 px-1">{apiOrigin}{provider.webhookUrl}</code> - copy its secret into &ldquo;Webhook secret&rdquo;.
      </p>
      <Message message={message} />
    </Section>
  );
}

function CredentialEditor({ provider, mode, credential, fromEnvironment, onChange }: { provider: any; mode: string; credential: any; fromEnvironment: boolean; onChange: () => void }) {
  const [save, { loading: saving }] = useMutation(SAVE);
  const [remove] = useMutation(DELETE);
  const [test, { loading: testing }] = useMutation(TEST);
  const [apiKey, setApiKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const active = provider.activeMode === mode;

  async function onSave() {
    setMessage(null);
    try {
      await save({ variables: { input: { provider: provider.provider, mode, apiKey: apiKey || null, webhookSecret: webhookSecret || undefined } } });
      setApiKey('');
      setWebhookSecret('');
      setMessage({ ok: true, text: 'Saved and encrypted.' });
      onChange();
    } catch (e) {
      setMessage({ ok: false, text: errorText(e, 'Could not save the key.') });
    }
  }

  async function onTest() {
    setMessage(null);
    try {
      const { data } = await test({ variables: { provider: provider.provider, mode } });
      setMessage({ ok: data.testIntegrationCredential.ok, text: data.testIntegrationCredential.message });
      onChange();
    } catch (e) {
      setMessage({ ok: false, text: errorText(e, 'The test failed.') });
    }
  }

  async function onDelete() {
    if (!window.confirm(`Delete the stored ${mode.toLowerCase()} key?`)) return;
    await remove({ variables: { provider: provider.provider, mode } });
    onChange();
  }

  return (
    <div className={`rounded-lg border p-4 ${active ? 'border-primary-300 bg-primary-50/40' : 'border-gray-200'}`}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <KeyRound className="h-4 w-4" /> {mode === 'TEST' ? 'Test key' : 'Live key'}
          {active && <span className="rounded-full bg-primary-100 px-2 py-0.5 text-xs font-medium text-primary-800">in use</span>}
        </h3>
      </div>
      <p className="mb-3 text-sm text-gray-700">
        {credential ? (
          <>Stored key <code className="rounded bg-gray-100 px-1">…{credential.last4}</code>{credential.hasWebhookSecret && ' · webhook secret set'}</>
        ) : fromEnvironment ? (
          'Using the key from the server configuration.'
        ) : (
          <span className="text-amber-700">No key yet.</span>
        )}
      </p>
      {credential?.lastTestedAt && (
        <p className={`mb-3 flex items-center gap-1 text-xs ${credential.lastTestOk ? 'text-green-700' : 'text-red-700'}`}>
          {credential.lastTestOk ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
          {credential.lastTestMessage} ({when(credential.lastTestedAt)})
        </p>
      )}
      <div className="space-y-3">
        <Field label={credential ? 'Replace API key' : 'API key'}>
          <input type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder={mode === 'TEST' ? 'EZTK…' : 'EZAK…'} className="input w-full font-mono" />
        </Field>
        <Field label="Webhook secret (optional)">
          <input type="password" autoComplete="off" value={webhookSecret} onChange={(event) => setWebhookSecret(event.target.value)} className="input w-full font-mono" />
        </Field>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" onClick={onSave} disabled={saving || (!apiKey && !webhookSecret) || !provider.encryptionConfigured} className="btn-primary">
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button type="button" onClick={onTest} disabled={testing || (!credential && !fromEnvironment)} className="btn-secondary">
          {testing ? 'Testing…' : 'Test connection'}
        </button>
        {credential && (
          <button type="button" onClick={onDelete} className="text-sm text-red-700 hover:underline">Delete</button>
        )}
      </div>
      <div className="mt-2"><Message message={message} /></div>
    </div>
  );
}
