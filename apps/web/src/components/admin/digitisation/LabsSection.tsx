'use client';

import { useEffect, useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { CheckCircle2, AlertTriangle, Plus, Trash2 } from 'lucide-react';
import { Field, Message, Section, errorText, when } from './shared';

const LAB_FIELDS = `
  code enabled name legalName street1 street2 postalCode city region country phone email
  routingCountries pickupDays pickupLeadDays receivingHours inboundServices returnServices
  parcelPresets { name maxItems lengthCm widthCm heightCm weightKg }
  notes complete updatedAt updatedBy
`;

const GET_LABS = gql`query DigitisationLabs { digitisationLabs { ${LAB_FIELDS} } }`;
const UPDATE_LAB = gql`
  mutation UpdateDigitisationLab($code: String!, $input: DigitisationLabInput!) {
    updateDigitisationLab(code: $code, input: $input) { ${LAB_FIELDS} }
  }
`;

const COUNTRIES = [
  { code: 'US', name: 'United States' },
  { code: 'FR', name: 'France' },
  { code: 'DE', name: 'Germany' },
  { code: 'GB', name: 'United Kingdom' },
  { code: 'CH', name: 'Switzerland' },
];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

type Preset = { name: string; maxItems: string; lengthCm: string; widthCm: string; heightCm: string; weightKg: string };

export function LabsSection() {
  const { data, loading, error, refetch } = useQuery(GET_LABS, { fetchPolicy: 'cache-and-network' });
  if (error) return <p className="text-sm text-red-700">{errorText(error, 'The labs could not be loaded.')}</p>;
  if (loading && !data) return <p className="text-sm text-gray-500">Loading…</p>;
  return (
    <div className="space-y-6">
      {(data?.digitisationLabs ?? []).map((lab: any) => (
        <LabEditor key={lab.code} lab={lab} onSaved={refetch} />
      ))}
    </div>
  );
}

function LabEditor({ lab, onSaved }: { lab: any; onSaved: () => void }) {
  const [save, { loading: saving }] = useMutation(UPDATE_LAB);
  const [form, setForm] = useState<any>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setForm({
      ...lab,
      inboundServices: lab.inboundServices.join(', '),
      returnServices: lab.returnServices.join(', '),
      parcelPresets: lab.parcelPresets.map((preset: any) =>
        Object.fromEntries(Object.entries(preset).filter(([key]) => key !== '__typename').map(([key, value]) => [key, String(value)])),
      ) as Preset[],
    });
  }, [lab.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!form) return null;
  const set = (patch: any) => setForm((current: any) => ({ ...current, ...patch }));
  const input = (key: string, props: Record<string, any> = {}) => (
    <input value={form[key] ?? ''} onChange={(event) => set({ [key]: event.target.value })} className="input w-full" {...props} />
  );
  const toggleIn = (key: 'routingCountries' | 'pickupDays', value: any) =>
    set({ [key]: form[key].includes(value) ? form[key].filter((entry: any) => entry !== value) : [...form[key], value] });
  const setPreset = (index: number, patch: Partial<Preset>) =>
    set({ parcelPresets: form.parcelPresets.map((preset: Preset, i: number) => (i === index ? { ...preset, ...patch } : preset)) });

  async function onSave() {
    setMessage(null);
    const split = (text: string) => text.split(',').map((entry) => entry.trim()).filter(Boolean);
    try {
      await save({
        variables: {
          code: lab.code,
          input: {
            enabled: form.enabled,
            name: form.name,
            legalName: form.legalName || null,
            street1: form.street1 || null,
            street2: form.street2 || null,
            postalCode: form.postalCode || null,
            city: form.city || null,
            region: form.region || null,
            phone: form.phone || null,
            email: form.email || null,
            routingCountries: form.routingCountries,
            pickupDays: form.pickupDays,
            pickupLeadDays: Number(form.pickupLeadDays) || 0,
            receivingHours: form.receivingHours || null,
            inboundServices: split(form.inboundServices),
            returnServices: split(form.returnServices),
            parcelPresets: form.parcelPresets.map((preset: Preset) => ({
              name: preset.name,
              maxItems: Math.trunc(Number(preset.maxItems)),
              lengthCm: Number(preset.lengthCm),
              widthCm: Number(preset.widthCm),
              heightCm: Number(preset.heightCm),
              weightKg: Number(preset.weightKg),
            })),
            notes: form.notes || null,
          },
        },
      });
      setMessage({ ok: true, text: 'Saved.' });
      onSaved();
    } catch (e) {
      setMessage({ ok: false, text: errorText(e, 'Could not save the lab.') });
    }
  }

  return (
    <Section
      title={`${lab.code === 'CH' ? '🇨🇭' : '🇺🇸'} ${lab.name}`}
      intro={
        <>
          {lab.complete ? (
            <span className="inline-flex items-center gap-1 text-green-700"><CheckCircle2 className="h-4 w-4" /> Address complete</span>
          ) : (
            <span className="inline-flex items-center gap-1 text-amber-700"><AlertTriangle className="h-4 w-4" /> Address, phone or e-mail missing - couriers need them</span>
          )}
          {lab.updatedBy && <span className="ml-2 text-gray-500">Last change {when(lab.updatedAt)} by {lab.updatedBy}</span>}
        </>
      }
      actions={
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={form.enabled} onChange={(event) => set({ enabled: event.target.checked })} />
          Lab open for orders
        </label>
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Name shown to customers">{input('name')}</Field>
        <Field label="Legal name (on labels and customs papers)">{input('legalName', { placeholder: 'Bruneau Music & Media Group LLC' })}</Field>
        <Field label="Street">{input('street1')}</Field>
        <Field label="Street, line 2">{input('street2')}</Field>
        <div className="grid grid-cols-[8rem_minmax(0,1fr)] gap-3">
          <Field label="Postal code">{input('postalCode')}</Field>
          <Field label="City">{input('city')}</Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label={lab.country === 'US' ? 'State' : 'Region (optional)'}>{input('region')}</Field>
          <Field label="Country"><input value={lab.country} disabled className="input w-full bg-gray-50" /></Field>
        </div>
        <Field label="Phone (for the courier)">{input('phone', { placeholder: '+41 …', inputMode: 'tel' })}</Field>
        <Field label="E-mail (for the courier)">{input('email', { type: 'email' })}</Field>
      </div>

      <div className="mt-6 grid gap-4 md:grid-cols-2">
        <div>
          <p className="text-sm font-medium text-gray-700">Collects from</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {COUNTRIES.map((country) => (
              <label key={country.code} className={`cursor-pointer rounded-full border px-3 py-1 text-sm ${form.routingCountries.includes(country.code) ? 'border-primary-500 bg-primary-50 text-primary-800' : 'border-gray-200 text-gray-600'}`}>
                <input type="checkbox" className="sr-only" checked={form.routingCountries.includes(country.code)} onChange={() => toggleIn('routingCountries', country.code)} />
                {country.name}
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-gray-500">An order goes to an open lab in the customer&rsquo;s own country first, otherwise to another open lab serving it.</p>
        </div>
        <div>
          <p className="text-sm font-medium text-gray-700">Pickup days</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {DAYS.map((day, index) => (
              <label key={day} className={`cursor-pointer rounded-full border px-3 py-1 text-sm ${form.pickupDays.includes(index + 1) ? 'border-primary-500 bg-primary-50 text-primary-800' : 'border-gray-200 text-gray-600'}`}>
                <input type="checkbox" className="sr-only" checked={form.pickupDays.includes(index + 1)} onChange={() => toggleIn('pickupDays', index + 1)} />
                {day}
              </label>
            ))}
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Field label="Earliest pickup" hint="working days after payment">{input('pickupLeadDays', { inputMode: 'numeric' })}</Field>
            <Field label="Receiving hours">{input('receivingHours', { placeholder: 'Mon-Fri 9-17' })}</Field>
          </div>
        </div>
        <Field label="Courier services for pickups" hint="EasyPost names, comma-separated: a carrier (DHLExpress, USPS, UPS, FedExDefault) or carrier:service (USPS:Priority, USPS:GroundAdvantage). Empty = all carriers.">{input('inboundServices')}</Field>
        <Field label="Courier services for returns" hint="Same format. Empty = all carriers.">{input('returnServices')}</Field>
      </div>

      <div className="mt-6">
        <p className="text-sm font-medium text-gray-700">Parcel presets</p>
        <p className="text-xs text-gray-500">The smallest box that fits the order&rsquo;s number of items is used for courier quotes.</p>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[40rem] text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-gray-500">
                <th className="py-1 pr-2">Name</th><th className="px-1">Up to items</th><th className="px-1">L cm</th><th className="px-1">W cm</th><th className="px-1">H cm</th><th className="px-1">kg</th><th />
              </tr>
            </thead>
            <tbody>
              {form.parcelPresets.map((preset: Preset, index: number) => (
                <tr key={index}>
                  <td className="py-1 pr-2"><input value={preset.name} onChange={(event) => setPreset(index, { name: event.target.value })} className="input w-full px-2 py-1" aria-label="Parcel name" /></td>
                  {(['maxItems', 'lengthCm', 'widthCm', 'heightCm', 'weightKg'] as const).map((field) => (
                    <td key={field} className="px-1"><input value={preset[field]} inputMode="decimal" onChange={(event) => setPreset(index, { [field]: event.target.value })} className="input w-20 px-2 py-1 text-right" aria-label={field} /></td>
                  ))}
                  <td>
                    <button type="button" aria-label="Remove preset" onClick={() => set({ parcelPresets: form.parcelPresets.filter((_: any, i: number) => i !== index) })} className="p-1 text-gray-400 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button type="button" onClick={() => set({ parcelPresets: [...form.parcelPresets, { name: '', maxItems: '', lengthCm: '', widthCm: '', heightCm: '', weightKg: '' }] })} className="mt-2 inline-flex items-center gap-1 text-sm text-primary-700 hover:underline">
          <Plus className="h-4 w-4" /> Add box
        </button>
      </div>

      <Field label="Internal notes (not shown to customers)" className="mt-6">
        <textarea value={form.notes ?? ''} onChange={(event) => set({ notes: event.target.value })} rows={3} className="input w-full" />
      </Field>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" onClick={onSave} disabled={saving} className="btn-primary">{saving ? 'Saving…' : 'Save lab'}</button>
        <Message message={message} />
      </div>
    </Section>
  );
}
