'use client';

import { useState } from 'react';
import { gql, useLazyQuery, useMutation, useQuery } from '@apollo/client';

// Admin → Digitisation → Shipping routes (docs/plans/digitisation-service.md,
// "Drop-off shipping"): per market and direction the carrier account and
// service, customs treatment per case (originals returned / no return) and
// drop-off set-up, the live checks and the on/off switch. A route opens only
// after its checks - rate, label, drop-off, final invoice and, across a
// border, a clearance per customs case; changing account, service or
// currency switches it off and clears them.

const ROUTE_FIELDS = `
  id market direction labCode enabled provider carrierAccountIds carrier service rateCurrency providerOptions
  customs customsStatus dropOff notes crossBorder blockers updatedAt
  checks {
    name required recorded passed mode at amountCents portalAmountCents currency trackingCode location firstScanAt quotedCents note reasons
    invoiceRef carrierCents adjustmentCents customsCharges missingCustoms documents
    customsCase entryRef procedure payer declaredValueCents dutyCents taxCents brokerageCents exemption conditionsMet wetCleaned
  }
`;
const GET_ROUTES = gql`query DigitisationRoutes { digitisationRoutes { ${ROUTE_FIELDS} } }`;
const UPDATE_ROUTE = gql`
  mutation UpdateDigitisationRoute($market: String!, $direction: String!, $input: DigitisationRouteInput!) {
    updateDigitisationRoute(market: $market, direction: $direction, input: $input) { ${ROUTE_FIELDS} }
  }
`;
const RECORD_CHECK = gql`
  mutation RecordDigitisationRouteCheck($market: String!, $direction: String!, $check: String!, $input: JSON!) {
    recordDigitisationRouteCheck(market: $market, direction: $direction, check: $check, input: $input) { ${ROUTE_FIELDS} }
  }
`;
const SET_ENABLED = gql`
  mutation SetDigitisationRouteEnabled($market: String!, $direction: String!, $enabled: Boolean!) {
    setDigitisationRouteEnabled(market: $market, direction: $direction, enabled: $enabled) { ${ROUTE_FIELDS} }
  }
`;

const PREVIEW = gql`
  query PreviewDigitisationRouteQuote($market: String!, $direction: String!, $address: DigitisationAddressInput!, $itemCount: Int, $declaredValueCents: Int, $mode: String) {
    previewDigitisationRouteQuote(market: $market, direction: $direction, address: $address, itemCount: $itemCount, declaredValueCents: $declaredValueCents, mode: $mode) {
      mode amountCents currency carrier service carrierAccountId problem
    }
  }
`;

const CHECK_HELP: Record<string, string> = {
  RATE: 'Price the account returned (live key) vs. the carrier portal for the same parcel, in the expected currency.',
  LABEL: 'A live label was bought and prints correctly (tracking number).',
  DROPOFF: 'A drop-off point accepted that label: the first carrier scan.',
  INVOICE: 'The final documents of that label, reconciled together: the carrier invoice (charges vs. the quote) and, if customs is billed separately, the broker invoice. Duty, import tax and brokerage are listed apart. Leave a charge empty only if no document states it - across a border that fails the check (a missing charge is not zero); a charge billed by both is flagged.',
  CUSTOMS_RETURN: 'A test parcel cleared under the "originals returned" treatment: same procedure and payer, every charge stated, within the estimate, conditions of any exemption evidenced. Opens the "return my originals" option; tick wet-cleaned records only if the parcel held them.',
  CUSTOMS_NO_RETURN: 'A test parcel cleared under the "no return" (definitive import) treatment. Opens donation and recycling.',
};

// Invoice lines: carrier charges (vs. the quote) and customs charges (apart).
const INVOICE_LINES: Array<[string, string, string]> = [
  ['transport', 'TRANSPORT', 'Transport'],
  ['fuel', 'FUEL', 'Fuel surcharge'],
  ['surcharge', 'SURCHARGE', 'Other surcharges'],
  ['other', 'OTHER', 'Other carrier charges'],
  ['duty', 'DUTY', 'Customs duty'],
  ['importTax', 'IMPORT_TAX', 'Import tax / VAT'],
  ['brokerage', 'BROKERAGE', 'Brokerage / clearance'],
];

const json = (value: unknown) => (value == null ? '' : JSON.stringify(value));
const cents = (value: string) => Math.round(Number(value.replace(',', '.')) * 100);

function RouteEditor({ route, onDone }: { route: any; onDone(): void }) {
  const [form, setForm] = useState({
    labCode: route.labCode,
    provider: route.provider,
    carrierAccountIds: route.carrierAccountIds.join(', '),
    carrier: route.carrier ?? '',
    service: route.service ?? '',
    rateCurrency: route.rateCurrency ?? '',
    providerOptions: json(route.providerOptions),
    customsReturn: json(route.customs?.RETURN),
    customsNoReturn: json(route.customs?.NO_RETURN),
    dropOffCarrier: route.dropOff?.carrierName ?? '',
    dropOffUrl: route.dropOff?.url ?? '',
    notes: route.notes ?? '',
  });
  const [error, setError] = useState('');
  const [save, { loading }] = useMutation(UPDATE_ROUTE);
  const field = (key: keyof typeof form, label: string, hint?: string) => (
    <label className="block text-sm">
      <span className="font-medium text-gray-700">{label}</span>
      <input value={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.value })} className="input mt-1 w-full" />
      {hint && <span className="mt-0.5 block text-xs text-muted">{hint}</span>}
    </label>
  );
  async function onSave() {
    setError('');
    try {
      await save({
        variables: {
          market: route.market,
          direction: route.direction,
          input: {
            labCode: form.labCode,
            provider: form.provider,
            carrierAccountIds: form.carrierAccountIds.split(',').map((id: string) => id.trim()).filter(Boolean),
            carrier: form.carrier,
            service: form.service,
            rateCurrency: form.rateCurrency,
            providerOptions: form.providerOptions,
            customs: `{${[
              form.customsReturn.trim() ? `"RETURN": ${form.customsReturn}` : '',
              form.customsNoReturn.trim() && route.direction === 'INBOUND' ? `"NO_RETURN": ${form.customsNoReturn}` : '',
            ]
              .filter(Boolean)
              .join(', ')}}`,
            dropOff: form.dropOffUrl || form.dropOffCarrier ? { carrierName: form.dropOffCarrier, url: form.dropOffUrl } : null,
            notes: form.notes,
          },
        },
      });
      onDone();
    } catch (e: any) {
      setError(e?.graphQLErrors?.[0]?.message ?? e?.message ?? 'Not saved.');
    }
  }
  return (
    <div className="mt-3 space-y-3 rounded-lg border border-gray-200 bg-gray-50 p-4">
      <p className="text-xs text-amber-800">Changing the account, service, currency, options or lab switches the route off and clears its checks.</p>
      <div className="grid gap-3 sm:grid-cols-3">
        {field('labCode', 'Lab')}
        {field('provider', 'Provider', 'EASYPOST')}
        {field('carrierAccountIds', 'EasyPost carrier account ids', 'ca_..., comma-separated')}
        {field('carrier', 'Carrier', 'as EasyPost names it, e.g. SwissPost, UPS, USPS')}
        {field('service', 'Service', 'exact EasyPost service name')}
        {field('rateCurrency', 'Account currency', 'CHF, EUR, GBP, USD')}
        {field('providerOptions', 'Shipment options (JSON)', '{"incoterm":"DAP"}')}
        {field('dropOffCarrier', 'Drop-off network name', route.direction === 'RETURN' ? 'not needed for returns' : 'e.g. Swiss Post')}
        {field('dropOffUrl', 'Drop-off finder link', 'https://..., {postalCode} {country} {city}')}
      </div>
      {route.crossBorder && (
        <div className="grid gap-3 sm:grid-cols-2">
          {field('customsReturn', 'Customs - originals returned (JSON)', '{"procedure":"...","payer":"CUSTOMER_AT_CHECKOUT","dutyPercent":0,"taxPercent":8.1,"brokerageCents":1500,"currency":"CHF","exemption":null,"conditions":null}')}
          {route.direction === 'INBOUND' && field('customsNoReturn', 'Customs - no return, definitive import (JSON)', 'Same fields. Duty, tax and brokerage must all be stated; no duty and no tax needs "exemption" and "conditions". "wetCleaned": true only once confirmed for wet-cleaned records.')}
        </div>
      )}
      {field('notes', 'Notes')}
      {error && <p className="text-sm text-red-700">{error}</p>}
      <button type="button" onClick={onSave} disabled={loading} className="btn-primary">{loading ? 'Saving…' : 'Save route'}</button>
    </div>
  );
}

// A dry-run price on this route for a sample address, also while the route
// is off: compare the LIVE price with the carrier portal before the RATE
// check. Nothing is bought.
function RatePreview({ route }: { route: any }) {
  const [form, setForm] = useState({ name: 'Rate check', street1: '', postalCode: '', city: '', region: '', phone: '', itemCount: '5', declaredValue: '100', mode: 'LIVE' });
  const [run, { data, loading, error }] = useLazyQuery(PREVIEW, { fetchPolicy: 'network-only' });
  const result = data?.previewDigitisationRouteQuote;
  const input = (key: keyof typeof form, label: string) => (
    <label className="block text-sm">
      <span className="font-medium text-gray-700">{label}</span>
      <input value={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.value })} className="input mt-1 w-full" />
    </label>
  );
  return (
    <div className="mt-3 space-y-3 rounded-lg border border-gray-200 bg-gray-50 p-4">
      <p className="text-xs text-muted">Sample customer address in {route.market}. Creates an EasyPost shipment in the chosen mode; no label is bought.</p>
      <div className="grid gap-3 sm:grid-cols-3">
        {input('street1', 'Street')}
        {input('postalCode', 'Postal code')}
        {input('city', 'City')}
        {route.market === 'US' && input('region', 'State')}
        {input('phone', 'Phone')}
        {input('itemCount', 'Items')}
        {input('declaredValue', `Declared value (${route.rateCurrency ?? 'route currency'})`)}
        <label className="block text-sm">
          <span className="font-medium text-gray-700">EasyPost mode</span>
          <select value={form.mode} onChange={(event) => setForm({ ...form, mode: event.target.value })} className="input mt-1 w-full">
            <option value="LIVE">LIVE</option>
            <option value="TEST">TEST</option>
          </select>
        </label>
      </div>
      <button
        type="button"
        className="btn-secondary text-sm"
        disabled={loading}
        onClick={() =>
          run({
            variables: {
              market: route.market,
              direction: route.direction,
              address: { name: form.name, street1: form.street1, postalCode: form.postalCode, city: form.city, region: form.region || null, country: route.market, phone: form.phone },
              itemCount: Number(form.itemCount) || 5,
              declaredValueCents: cents(form.declaredValue || '0'),
              mode: form.mode,
            },
          })
        }
      >
        {loading ? 'Pricing…' : 'Get price'}
      </button>
      {error && <p className="text-sm text-red-700">{error.graphQLErrors?.[0]?.message ?? error.message}</p>}
      {result && (
        <p className="text-sm text-gray-800">
          {result.problem
            ? `${result.mode}: ${result.problem}`
            : `${result.mode}: ${result.carrier} ${result.service} on ${result.carrierAccountId} - ${(result.amountCents / 100).toFixed(2)} ${result.currency}`}
        </p>
      )}
    </div>
  );
}

function CheckForm({ route, check, onDone }: { route: any; check: string; onDone(): void }) {
  const [values, setValues] = useState<Record<string, string>>({ mode: 'LIVE', currency: route.rateCurrency ?? '' });
  const [printable, setPrintable] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState('');
  const [record, { loading }] = useMutation(RECORD_CHECK);
  const input = (key: string, label: string, props: Record<string, any> = {}) => (
    <label className="block text-xs">
      <span className="font-medium text-gray-700">{label}</span>
      <input value={values[key] ?? ''} onChange={(event) => setValues({ ...values, [key]: event.target.value })} className="input mt-0.5 w-full" {...props} />
    </label>
  );
  async function onRecord() {
    setError('');
    const payload: Record<string, unknown> = { mode: values.mode, note: values.note || null };
    if (check === 'RATE') Object.assign(payload, { amountCents: cents(values.amount ?? ''), portalAmountCents: values.portal ? cents(values.portal) : null, currency: values.currency });
    if (check === 'LABEL') Object.assign(payload, { trackingCode: values.trackingCode, printable });
    if (check === 'DROPOFF') Object.assign(payload, { trackingCode: values.trackingCode, location: values.location, accepted, firstScanAt: values.firstScanAt ? new Date(values.firstScanAt).toISOString() : null });
    if (check === 'INVOICE') {
      const stated = (rows: Array<[string, string, string]>, prefix = '') => rows.filter(([key]) => (values[prefix + key] ?? '').trim() !== '').map(([key, kind]) => ({ kind, amountCents: cents(values[prefix + key]) }));
      const documents = [{ issuer: 'CARRIER', ref: values.invoiceRef, currency: values.currency, lines: stated(INVOICE_LINES) }];
      if ((values.brokerRef ?? '').trim()) documents.push({ issuer: 'BROKER', ref: values.brokerRef, currency: values.brokerCurrency, lines: stated(INVOICE_LINES.filter(([, kind]) => ['DUTY', 'IMPORT_TAX', 'BROKERAGE'].includes(kind)), 'broker_') });
      Object.assign(payload, { quotedCents: cents(values.quoted ?? ''), documents });
    }
    if (check.startsWith('CUSTOMS_')) {
      const optional = (key: string) => ((values[key] ?? '').trim() === '' ? null : cents(values[key]));
      Object.assign(payload, {
        entryRef: values.entryRef,
        procedure: values.procedure,
        payer: values.payer,
        currency: values.currency,
        declaredValueCents: cents(values.declared ?? ''),
        dutyCents: optional('duty'),
        taxCents: optional('tax'),
        brokerageCents: optional('brokerage'),
        evidence: values.evidence,
        conditionsMet: accepted,
        wetCleaned: printable,
      });
    }
    try {
      await record({ variables: { market: route.market, direction: route.direction, check, input: payload } });
      onDone();
    } catch (e: any) {
      setError(e?.graphQLErrors?.[0]?.message ?? e?.message ?? 'Not recorded.');
    }
  }
  return (
    <div className="mt-2 space-y-2 rounded-lg border border-gray-200 bg-white p-3">
      <p className="text-xs text-muted">{CHECK_HELP[check]}</p>
      <div className="grid gap-2 sm:grid-cols-4">
        <label className="block text-xs">
          <span className="font-medium text-gray-700">Key</span>
          <select value={values.mode} onChange={(event) => setValues({ ...values, mode: event.target.value })} className="input mt-0.5 w-full">
            <option value="LIVE">LIVE</option>
            <option value="TEST">TEST (does not open the route)</option>
          </select>
        </label>
        {check === 'RATE' && <>{input('amount', 'Account price', { placeholder: '10.50' })}{input('portal', 'Carrier portal price', { placeholder: '10.50' })}{input('currency', 'Currency')}</>}
        {check === 'LABEL' && <>{input('trackingCode', 'Tracking number')}<label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={printable} onChange={(event) => setPrintable(event.target.checked)} /> Printed and scannable</label></>}
        {check === 'DROPOFF' && <>{input('trackingCode', 'Tracking number')}{input('location', 'Drop-off point')}{input('firstScanAt', 'First carrier scan', { type: 'datetime-local' })}<label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} /> Accepted at the counter</label></>}
        {check === 'INVOICE' && (
          <>
            {input('invoiceRef', 'Invoice number')}
            {input('quoted', 'Quoted', { placeholder: '10.50' })}
            {input('currency', 'Currency')}
            {INVOICE_LINES.map(([key, , label]) => input(key, `Carrier: ${label}`, { placeholder: 'not stated' }))}
            {input('brokerRef', 'Broker invoice no. (if billed separately)')}
            {input('brokerCurrency', 'Broker currency')}
            {INVOICE_LINES.filter(([, kind]) => ['DUTY', 'IMPORT_TAX', 'BROKERAGE'].includes(kind)).map(([key, , label]) => input(`broker_${key}`, `Broker: ${label}`, { placeholder: 'not stated' }))}
          </>
        )}
        {check.startsWith('CUSTOMS_') && (
          <>
            {input('entryRef', 'Customs entry / declaration no.')}
            {input('procedure', 'Procedure applied')}
            {input('payer', 'Charges billed to')}
            {input('currency', 'Charges currency')}
            {input('declared', 'Declared value', { placeholder: '100.00' })}
            {input('duty', 'Duty', { placeholder: 'not stated' })}
            {input('tax', 'Import tax', { placeholder: 'not stated' })}
            {input('brokerage', 'Brokerage', { placeholder: 'not stated' })}
            {input('evidence', 'Evidence (documents)')}
            <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} /> Conditions of the exemption met and evidenced</label>
            <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={printable} onChange={(event) => setPrintable(event.target.checked)} /> The parcel held wet-cleaned records</label>
          </>
        )}
      </div>
      {input('note', 'Note (optional)')}
      {error && <p className="text-xs text-red-700">{error}</p>}
      <button type="button" onClick={onRecord} disabled={loading} className="btn-secondary text-xs">{loading ? 'Recording…' : `Record ${check} check`}</button>
    </div>
  );
}

export function RoutesSection() {
  const { data, loading, error, refetch } = useQuery(GET_ROUTES, { fetchPolicy: 'cache-and-network' });
  const [setEnabled, { loading: switching }] = useMutation(SET_ENABLED);
  const [editing, setEditing] = useState<string | null>(null);
  const [checking, setChecking] = useState<{ id: string; check: string } | null>(null);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const routes = data?.digitisationRoutes ?? [];

  async function toggle(route: any) {
    setMessage('');
    if (!route.enabled && !window.confirm(`Open ${route.market} ${route.direction === 'INBOUND' ? '→ lab' : '← lab'} for customers? Labels will be bought on this account.`)) return;
    try {
      await setEnabled({ variables: { market: route.market, direction: route.direction, enabled: !route.enabled } });
    } catch (e: any) {
      setMessage(e?.graphQLErrors?.[0]?.message ?? e?.message ?? 'Not switched.');
    }
  }

  return (
    <section className="space-y-4 rounded-xl border border-gray-200 bg-white p-5">
      <div>
        <h2 className="text-lg font-semibold text-ink">Shipping routes</h2>
        <p className="mt-1 text-sm text-muted">
          No pickups: customers print a prepaid label and drop the parcel off. A route opens only after its live checks - a real price in the expected currency, a usable label and a drop-off point that accepted it. Switching a route off stops new orders at once; paid orders still get their quoted label.
        </p>
      </div>
      {loading && !data && <p className="text-sm text-muted">Loading…</p>}
      {error && <p className="text-sm text-red-700">{error.message}</p>}
      {message && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{message}</p>}
      <div className="space-y-3">
        {routes.map((route: any) => (
          <div key={route.id} className="rounded-lg border border-gray-200 p-4" data-testid={`route-${route.id}`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="font-semibold text-ink">
                  {route.direction === 'INBOUND' ? `${route.market} → lab ${route.labCode}` : `lab ${route.labCode} → ${route.market}`}
                  <span className={`ml-2 rounded-full px-2 py-0.5 text-xs font-medium ${route.enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-100 text-gray-700'}`}>{route.enabled ? 'On' : 'Off'}</span>
                  {route.crossBorder && <span className="ml-2 rounded-full bg-sky-100 px-2 py-0.5 text-xs text-sky-800">customs</span>}
                </p>
                <p className="text-sm text-muted">
                  {route.carrier && route.service ? `${route.carrier} ${route.service}` : 'No service'} · {route.carrierAccountIds.length ? route.carrierAccountIds.join(', ') : 'no account'} · {route.rateCurrency ?? '—'}
                </p>
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={() => setPreviewing(previewing === route.id ? null : route.id)} disabled={!route.carrier || !route.carrierAccountIds.length} className="btn-secondary text-sm">{previewing === route.id ? 'Close preview' : 'Preview rate'}</button>
                <button type="button" onClick={() => setEditing(editing === route.id ? null : route.id)} className="btn-secondary text-sm">{editing === route.id ? 'Close' : 'Configure'}</button>
                <button type="button" onClick={() => toggle(route)} disabled={switching || (!route.enabled && route.blockers.length > 0)} className={route.enabled ? 'btn-secondary text-sm' : 'btn-primary text-sm'}>
                  {route.enabled ? 'Switch off' : 'Switch on'}
                </button>
              </div>
            </div>
            <ul className="mt-3 flex flex-wrap gap-2 text-xs">
              {route.checks.map((check: any) => (
                <li key={check.name}>
                  <button
                    type="button"
                    onClick={() => setChecking(checking?.id === route.id && checking?.check === check.name ? null : { id: route.id, check: check.name })}
                    className={`rounded-full border px-2.5 py-1 ${!check.recorded ? 'border-gray-300 text-gray-600' : check.passed && check.mode === 'LIVE' ? 'border-emerald-300 bg-emerald-50 text-emerald-800' : 'border-red-300 bg-red-50 text-red-800'}`}
                    title={check.recorded ? `${check.mode} · ${check.at ? new Date(check.at).toLocaleString() : ''}${check.reasons?.length ? ` · ${check.reasons.join(' ')}` : ''}${check.note ? ` · ${check.note}` : ''}` : 'Not run'}
                  >
                    {check.name}: {!check.recorded ? 'not run' : check.passed ? (check.mode === 'LIVE' ? 'passed' : 'test only') : 'failed'}
                  </button>
                </li>
              ))}
            </ul>
            {checking && checking.id === route.id && <CheckForm route={route} check={checking.check} onDone={() => { setChecking(null); refetch(); }} />}
            {route.customsStatus.length > 0 && (
              <p className="mt-2 text-xs text-muted">
                {route.customsStatus
                  .map((c: any) => `${c.customsCase === 'RETURN' ? 'Return originals' : 'Donate / recycle'}: ${c.open ? (c.customsCase === 'RETURN' ? (c.openForWetCleaned ? 'open' : 'open, not for wet-cleaned records') : 'open') : 'closed (not confirmed)'}`)
                  .join(' · ')}
              </p>
            )}
            {!route.enabled && route.blockers.length > 0 && (
              <ul className="mt-2 list-inside list-disc text-xs text-amber-900">
                {route.blockers.map((blocker: string) => <li key={blocker}>{blocker}</li>)}
              </ul>
            )}
            {previewing === route.id && <RatePreview route={route} />}
            {editing === route.id && <RouteEditor route={route} onDone={() => { setEditing(null); refetch(); }} />}
          </div>
        ))}
      </div>
    </section>
  );
}
