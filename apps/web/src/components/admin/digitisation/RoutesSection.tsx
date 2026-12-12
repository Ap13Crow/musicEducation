'use client';

import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';

// Admin → Digitisation → Shipping routes (docs/plans/digitisation-service.md,
// "Drop-off shipping"): per market and direction the carrier account and
// service, customs and drop-off set-up, the live checks and the on/off
// switch. A route opens only after its checks; changing account, service or
// currency switches it off and clears them.

const ROUTE_FIELDS = `
  id market direction labCode enabled provider carrierAccountIds carrier service rateCurrency providerOptions
  customsProcedure importChargesPayer importCharges dropOff notes crossBorder blockers updatedAt
  checks { name required recorded passed mode at amountCents portalAmountCents currency trackingCode location firstScanAt invoicedCents quotedCents note }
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

const CHECK_HELP: Record<string, string> = {
  RATE: 'Price the account returned (live key) vs. the carrier portal for the same parcel, in the expected currency.',
  LABEL: 'A live label was bought and prints correctly (tracking number).',
  DROPOFF: 'A drop-off point accepted that label: the first carrier scan.',
  INVOICE: 'The carrier invoice for that label vs. the quote (reported).',
};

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
    customsProcedure: route.customsProcedure ?? '',
    importChargesPayer: route.importChargesPayer ?? '',
    importCharges: json(route.importCharges),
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
            customsProcedure: form.customsProcedure,
            importChargesPayer: form.importChargesPayer,
            importCharges: form.importCharges,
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
        <div className="grid gap-3 sm:grid-cols-3">
          {field('customsProcedure', 'Customs procedure (confirmed)', 'e.g. temporary importation for processing, DAP')}
          {field('importChargesPayer', 'Import charges paid by', 'CUSTOMER_AT_CHECKOUT, CUSTOMER_ON_DELIVERY or LAB')}
          {field('importCharges', 'Import charges estimate (JSON)', '{"taxPercent":8.1,"dutyPercent":0,"brokerageCents":1500,"currency":"CHF"}')}
        </div>
      )}
      {field('notes', 'Notes')}
      {error && <p className="text-sm text-red-700">{error}</p>}
      <button type="button" onClick={onSave} disabled={loading} className="btn-primary">{loading ? 'Saving…' : 'Save route'}</button>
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
    if (check === 'INVOICE') Object.assign(payload, { invoicedCents: cents(values.invoiced ?? ''), quotedCents: cents(values.quoted ?? ''), currency: values.currency });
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
        {check === 'INVOICE' && <>{input('quoted', 'Quoted', { placeholder: '10.50' })}{input('invoiced', 'Invoiced', { placeholder: '10.50' })}{input('currency', 'Currency')}</>}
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
                    title={check.recorded ? `${check.mode} · ${check.at ? new Date(check.at).toLocaleString() : ''}${check.note ? ` · ${check.note}` : ''}` : 'Not run'}
                  >
                    {check.name}{check.required ? '' : ' (report)'}: {!check.recorded ? 'not run' : check.passed ? (check.mode === 'LIVE' ? 'passed' : 'test only') : 'failed'}
                  </button>
                </li>
              ))}
            </ul>
            {checking && checking.id === route.id && <CheckForm route={route} check={checking.check} onDone={() => { setChecking(null); refetch(); }} />}
            {!route.enabled && route.blockers.length > 0 && (
              <ul className="mt-2 list-inside list-disc text-xs text-amber-900">
                {route.blockers.map((blocker: string) => <li key={blocker}>{blocker}</li>)}
              </ul>
            )}
            {editing === route.id && <RouteEditor route={route} onDone={() => { setEditing(null); refetch(); }} />}
          </div>
        ))}
      </div>
    </section>
  );
}
