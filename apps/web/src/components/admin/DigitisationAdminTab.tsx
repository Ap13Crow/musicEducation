'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { gql, useMutation, useQuery } from '@apollo/client';
import { ExternalLink, History, Plus, Trash2 } from 'lucide-react';
import { LabsSection } from './digitisation/LabsSection';
import { LogisticsKeysSection } from './digitisation/LogisticsKeysSection';
import { PoliciesSection } from './digitisation/PoliciesSection';
import { RightsSection } from './digitisation/RightsSection';
import { EmailsSection } from './digitisation/EmailsSection';
import { AuditLogSection } from './digitisation/AuditLogSection';
import { OrdersSection } from './digitisation/OrdersSection';
import { RoutesSection } from './digitisation/RoutesSection';
import { formatMoney } from '@/lib/digitisation';

// Admin → Digitisation (docs/plans/digitisation-service.md, slices 2 + 5b):
// the back office for the digitisation service - open it to visitors,
// prices (every save publishes a new version; orders keep theirs), labs and
// delivery, courier API keys, policy documents, copyright rules, e-mail
// texts and the change log. Every change is recorded in AdminAuditLog.

const SECTIONS = [
  { id: 'orders', label: 'Orders' },
  { id: 'prices', label: 'Service & prices' },
  { id: 'labs', label: 'Labs' },
  { id: 'routes', label: 'Shipping routes' },
  { id: 'keys', label: 'API keys' },
  { id: 'policies', label: 'Documents' },
  { id: 'rights', label: 'Copyright' },
  { id: 'emails', label: 'E-mails' },
  { id: 'log', label: 'Change log' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

export function DigitisationAdminTab() {
  const [section, setSection] = useState<SectionId>('orders');
  return (
    <div className="space-y-6">
      <nav className="flex flex-wrap gap-1 rounded-xl border border-gray-200 bg-white p-1" aria-label="Digitisation settings">
        {SECTIONS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            onClick={() => setSection(entry.id)}
            aria-current={section === entry.id ? 'page' : undefined}
            className={`rounded-lg px-3 py-1.5 text-sm font-medium ${section === entry.id ? 'bg-primary-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}
          >
            {entry.label}
          </button>
        ))}
      </nav>
      {section === 'orders' && <OrdersSection />}
      {section === 'prices' && <PricesSection />}
      {section === 'labs' && <LabsSection />}
      {section === 'routes' && <RoutesSection />}
      {section === 'keys' && <LogisticsKeysSection />}
      {section === 'policies' && <PoliciesSection />}
      {section === 'rights' && <RightsSection />}
      {section === 'emails' && <EmailsSection />}
      {section === 'log' && <AuditLogSection />}
    </div>
  );
}

const CURRENCIES = ['USD', 'EUR', 'GBP', 'CHF'] as const;

const GET_DIGITISATION_ADMIN = gql`
  query DigitisationAdmin {
    adminSettings { key value }
    digitisationPriceVersions(limit: 20) {
      priceVersionId publishedAt note createdBy
      skus { sku kind label description prices { currency amountCents active } }
      rules { discountTiers { minItems percent } shippingBufferPercent insurancePercent }
    }
  }
`;

const SAVE_SETTING = gql`
  mutation SaveDigitisationSetting($key: String!, $value: String!) { updateAdminSetting(key: $key, value: $value) { key value } }
`;

const PUBLISH = gql`
  mutation PublishDigitisationPriceList($input: PublishDigitisationPriceListInput!) {
    publishDigitisationPriceList(input: $input) { priceVersionId }
  }
`;

const PREVIEW_QUOTE = gql`
  query DigitisationAdminPreview($input: DigitisationQuoteInput!) {
    digitisationQuote(input: $input) { currency totalCents discountPercent lines { label quantity totalCents } }
  }
`;

type Cell = { amount: string; active: boolean };
type Grid = Record<string, Record<string, Cell>>; // sku -> currency -> cell

const toAmount = (cents: number) => (cents / 100).toFixed(2).replace(/\.00$/, '');

function PricesSection() {
  const { data, loading, error, refetch } = useQuery(GET_DIGITISATION_ADMIN, { fetchPolicy: 'cache-and-network' });
  const [saveSetting, { loading: savingSetting }] = useMutation(SAVE_SETTING);
  const [publish, { loading: publishing }] = useMutation(PUBLISH);
  const versions: any[] = data?.digitisationPriceVersions ?? [];
  const current = versions[0];
  const enabled = data?.adminSettings?.find((setting: any) => setting.key === 'digitisation.enabled')?.value === 'true';

  const [grid, setGrid] = useState<Grid>({});
  const [tiers, setTiers] = useState<{ minItems: string; percent: string }[]>([]);
  const [buffer, setBuffer] = useState('5');
  const [insurance, setInsurance] = useState('2');
  const [note, setNote] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  // Load the newest version into the editor.
  const loadedId = current?.priceVersionId;
  useEffect(() => {
    if (!current) return;
    const next: Grid = {};
    for (const sku of current.skus) {
      next[sku.sku] = {};
      for (const currency of CURRENCIES) {
        const price = sku.prices.find((p: any) => p.currency === currency);
        next[sku.sku][currency] = { amount: price ? toAmount(price.amountCents) : '', active: price ? price.active : false };
      }
    }
    setGrid(next);
    setTiers(current.rules.discountTiers.map((tier: any) => ({ minItems: String(tier.minItems), percent: String(tier.percent) })));
    setBuffer(String(current.rules.shippingBufferPercent));
    setInsurance(String(current.rules.insurancePercent));
  }, [loadedId]); // eslint-disable-line react-hooks/exhaustive-deps

  const setCell = (sku: string, currency: string, patch: Partial<Cell>) =>
    setGrid((g) => ({ ...g, [sku]: { ...g[sku], [currency]: { ...g[sku][currency], ...patch } } }));

  async function onPublish() {
    setMessage(null);
    const prices: any[] = [];
    for (const [sku, byCurrency] of Object.entries(grid)) {
      for (const [currency, cell] of Object.entries(byCurrency)) {
        if (cell.amount.trim() === '') continue;
        const value = Number(cell.amount.replace(',', '.'));
        if (!Number.isFinite(value) || value < 0) {
          setMessage({ ok: false, text: `${sku} ${currency}: "${cell.amount}" is not a price.` });
          return;
        }
        prices.push({ sku, currency, amountCents: Math.round(value * 100), active: cell.active });
      }
    }
    const rules = {
      discountTiers: tiers
        .filter((tier) => tier.minItems.trim() && tier.percent.trim())
        .map((tier) => ({ minItems: Math.trunc(Number(tier.minItems)), percent: Number(tier.percent) })),
      shippingBufferPercent: Number(buffer) || 0,
      insurancePercent: Number(insurance) || 0,
    };
    try {
      await publish({ variables: { input: { prices, rules, note: note.trim() || null } } });
      setNote('');
      setMessage({ ok: true, text: 'Published. New quotes use this price list; existing orders keep theirs.' });
      await refetch();
    } catch (e: any) {
      setMessage({ ok: false, text: e?.message ?? 'Could not publish the price list.' });
    }
  }

  async function toggleEnabled() {
    await saveSetting({ variables: { key: 'digitisation.enabled', value: enabled ? 'false' : 'true' } });
    await refetch();
  }

  if (error) return <p className="text-sm text-red-700">The digitisation settings could not be loaded: {error.message}</p>;
  if (loading && !data) return <p className="text-sm text-gray-500">Loading…</p>;

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-gray-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Digitisation service</h2>
            <p className="text-sm text-gray-600">
              {enabled
                ? 'Open to visitors: /library/digitise and the Library call-to-action are visible to everyone.'
                : 'Preview only: visitors see "opens soon"; admins see the full page.'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Link href="/library/digitise" className="inline-flex items-center gap-1 text-sm text-primary-700 hover:underline">
              Open page <ExternalLink className="h-3.5 w-3.5" />
            </Link>
            <button type="button" onClick={toggleEnabled} disabled={savingSetting} className={enabled ? 'btn-secondary' : 'btn-primary'}>
              {enabled ? 'Switch off for visitors' : 'Open to visitors'}
            </button>
          </div>
        </div>
        {!enabled && (
          <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
            Each market opens only once its shipping route has passed its live checks (Shipping routes). Admins can try a configured route while EasyPost runs on the test key; payments are real and can be cancelled for a full refund.
          </p>
        )}
      </section>

      <section className="rounded-xl border border-gray-200 bg-white p-5">
        <h2 className="text-lg font-semibold">Price list</h2>
        <p className="mb-4 text-sm text-gray-600">
          Prices in each currency (whole amounts or with cents). Untick a price to stop offering it in that currency; leave it empty to never offer it.
          {current && <> Current version published {new Date(current.publishedAt).toLocaleString()}{current.createdBy ? ` by ${current.createdBy}` : ''}.</>}
        </p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[44rem] text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs uppercase tracking-wide text-gray-500">
                <th className="py-2 pr-3">Item</th>
                {CURRENCIES.map((currency) => <th key={currency} className="px-2 py-2">{currency}</th>)}
              </tr>
            </thead>
            <tbody>
              {(current?.skus ?? []).map((sku: any) => (
                <tr key={sku.sku} className="border-b border-gray-100 align-top">
                  <td className="py-2 pr-3">
                    <p className="font-medium text-gray-900">{sku.label}</p>
                    <p className="text-xs text-gray-500">{sku.kind.toLowerCase().replace('_', ' ')} · {sku.sku}</p>
                  </td>
                  {CURRENCIES.map((currency) => {
                    const cell = grid[sku.sku]?.[currency] ?? { amount: '', active: false };
                    return (
                      <td key={currency} className="px-2 py-2">
                        <div className="flex items-center gap-1.5">
                          <input
                            aria-label={`${sku.label} ${currency}`}
                            value={cell.amount}
                            inputMode="decimal"
                            onChange={(event) => setCell(sku.sku, currency, { amount: event.target.value, active: cell.amount === '' ? true : cell.active })}
                            className="input w-20 px-2 py-1 text-right tabular-nums"
                          />
                          <input
                            type="checkbox"
                            aria-label={`Offer ${sku.label} in ${currency}`}
                            checked={cell.active && cell.amount !== ''}
                            disabled={cell.amount === ''}
                            onChange={(event) => setCell(sku.sku, currency, { active: event.target.checked })}
                          />
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="mt-6 grid gap-6 md:grid-cols-2">
          <div>
            <h3 className="mb-2 text-sm font-semibold">Volume discount (on the service, not on extras)</h3>
            <div className="space-y-2">
              {tiers.map((tier, index) => (
                <div key={index} className="flex items-center gap-2 text-sm">
                  from
                  <input value={tier.minItems} inputMode="numeric" aria-label="Minimum items" onChange={(event) => setTiers((list) => list.map((t, i) => (i === index ? { ...t, minItems: event.target.value } : t)))} className="input w-16 px-2 py-1" />
                  items
                  <input value={tier.percent} inputMode="decimal" aria-label="Discount percent" onChange={(event) => setTiers((list) => list.map((t, i) => (i === index ? { ...t, percent: event.target.value } : t)))} className="input w-16 px-2 py-1" />
                  % off
                  <button type="button" aria-label="Remove tier" onClick={() => setTiers((list) => list.filter((_, i) => i !== index))} className="p-1 text-gray-400 hover:text-red-600">
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
              <button type="button" onClick={() => setTiers((list) => [...list, { minItems: '', percent: '' }])} className="inline-flex items-center gap-1 text-sm text-primary-700 hover:underline">
                <Plus className="h-4 w-4" /> Add tier
              </button>
            </div>
          </div>
          <div className="space-y-3 text-sm">
            <label className="flex items-center gap-2">
              Shipping buffer on live courier rates
              <input value={buffer} inputMode="decimal" onChange={(event) => setBuffer(event.target.value)} className="input w-16 px-2 py-1" /> %
            </label>
            <label className="flex items-center gap-2">
              Insurance, of the declared value
              <input value={insurance} inputMode="decimal" onChange={(event) => setInsurance(event.target.value)} className="input w-16 px-2 py-1" /> %
            </label>
            <label className="block">
              Note for this version (optional)
              <input value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} placeholder="e.g. 2027 prices" className="input mt-1 w-full" />
            </label>
          </div>
        </div>

        {message && <p className={`mt-4 text-sm ${message.ok ? 'text-green-700' : 'text-red-700'}`}>{message.text}</p>}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button type="button" onClick={onPublish} disabled={publishing} className="btn-primary">
            {publishing ? 'Publishing…' : 'Publish new price list'}
          </button>
          <span className="text-xs text-gray-500">Existing orders keep the prices they were quoted.</span>
        </div>
      </section>

      <QuotePreview />

      <section className="rounded-xl border border-gray-200 bg-white p-5">
        <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold"><History className="h-5 w-5" /> Price list history</h2>
        <ul className="divide-y divide-gray-100 text-sm">
          {versions.map((version, index) => (
            <li key={version.priceVersionId} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span>
                {new Date(version.publishedAt).toLocaleString()}
                {index === 0 && <span className="ml-2 rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700">current</span>}
                {version.note && <span className="ml-2 text-gray-600">- {version.note}</span>}
              </span>
              <span className="text-xs text-gray-500">{version.createdBy ?? 'system'}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

// Try a basket against the current (published) price list.
function QuotePreview() {
  const [country, setCountry] = useState('US');
  const [sku, setSku] = useState('VINYL_LP');
  const [quantity, setQuantity] = useState('12');
  const input = useMemo(() => ({ country, lines: [{ sku, quantity: Math.max(1, Math.trunc(Number(quantity)) || 1) }] }), [country, sku, quantity]);
  const { data, error } = useQuery(PREVIEW_QUOTE, { variables: { input }, fetchPolicy: 'network-only' });
  const quote = data?.digitisationQuote;
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-5">
      <h2 className="mb-3 text-lg font-semibold">Preview a quote</h2>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <input value={quantity} inputMode="numeric" onChange={(event) => setQuantity(event.target.value)} className="input w-16 px-2 py-1" aria-label="Quantity" />
        <select value={sku} onChange={(event) => setSku(event.target.value)} className="input w-auto py-1" aria-label="Media">
          {['CASSETTE', 'VINYL_LP', 'VINYL_SINGLE', 'SHELLAC_78', 'AUDIO_CD'].map((value) => <option key={value}>{value}</option>)}
        </select>
        from
        <select value={country} onChange={(event) => setCountry(event.target.value)} className="input w-auto py-1" aria-label="Country">
          {['US', 'FR', 'DE', 'GB', 'CH'].map((value) => <option key={value}>{value}</option>)}
        </select>
        {quote && (
          <span className="font-semibold">
            = {formatMoney(quote.totalCents, quote.currency)}
            {quote.discountPercent > 0 && <span className="font-normal text-gray-500"> (incl. {quote.discountPercent}% volume discount and handling)</span>}
          </span>
        )}
        {error && <span className="text-red-700">{error.message}</span>}
      </div>
    </section>
  );
}
