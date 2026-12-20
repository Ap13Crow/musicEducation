'use client';

import { useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { MapPin } from 'lucide-react';

// The account's own postal address (user decision 2026-12-20): private,
// used to fill in orders - checkout asks to confirm it as the shipping
// address or to enter another one, and the order's country follows it.
// First and last name are separate fields (never one "Full name").

export const POSTAL_ADDRESS_FIELDS = 'firstName lastName company street1 street2 postalCode city region country phone updatedAt';
export const MY_POSTAL_ADDRESS = gql`query MyPostalAddress { myPostalAddress { ${POSTAL_ADDRESS_FIELDS} } }`;
export const SAVE_POSTAL_ADDRESS = gql`
  mutation SaveMyPostalAddress($input: PostalAddressInput) { saveMyPostalAddress(input: $input) { ${POSTAL_ADDRESS_FIELDS} } }
`;

export type SavedAddress = {
  firstName: string; lastName: string; company: string | null; street1: string; street2: string | null;
  postalCode: string; city: string; region: string | null; country: string; phone: string | null;
};

// The countries offered here; any other can be typed as its ISO code.
export const ADDRESS_COUNTRIES: Array<[string, string]> = [
  ['CH', 'Switzerland'], ['DE', 'Germany'], ['FR', 'France'], ['GB', 'United Kingdom'], ['US', 'United States'],
  ['AT', 'Austria'], ['BE', 'Belgium'], ['ES', 'Spain'], ['IT', 'Italy'], ['LU', 'Luxembourg'], ['NL', 'Netherlands'], ['PT', 'Portugal'],
];
export const countryName = (code: string) => ADDRESS_COUNTRIES.find(([value]) => value === code)?.[1] ?? code;

const EMPTY = { firstName: '', lastName: '', company: '', street1: '', street2: '', postalCode: '', city: '', region: '', country: 'CH', phone: '' };

export function formatAddress(address: SavedAddress): string[] {
  return [
    `${address.firstName} ${address.lastName}`,
    address.company,
    address.street1,
    address.street2,
    [address.postalCode, address.city, address.region].filter(Boolean).join(' '),
    countryName(address.country),
  ].filter(Boolean) as string[];
}

export function PostalAddressCard() {
  const { data, loading } = useQuery(MY_POSTAL_ADDRESS, { fetchPolicy: 'cache-and-network' });
  const [save, { loading: saving }] = useMutation(SAVE_POSTAL_ADDRESS, {
    update(cache, { data: result }) {
      cache.writeQuery({ query: MY_POSTAL_ADDRESS, data: { myPostalAddress: result?.saveMyPostalAddress ?? null } });
    },
  });
  const saved: SavedAddress | null = data?.myPostalAddress ?? null;
  const [form, setForm] = useState<typeof EMPTY | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const edit = () => {
    setMessage(null);
    setForm(saved ? { ...EMPTY, ...Object.fromEntries(Object.entries(saved).map(([key, value]) => [key, value ?? ''])) } as typeof EMPTY : { ...EMPTY });
  };
  const input = (key: keyof typeof EMPTY, label: string, props: Record<string, any> = {}) => (
    <label className="block text-sm">
      <span className="font-medium text-gray-700">{label}</span>
      <input id={`postal-${key}`} value={form![key]} onChange={(event) => setForm({ ...form!, [key]: event.target.value })} className="input mt-1 w-full" maxLength={100} {...props} />
    </label>
  );

  async function onSave(event: React.FormEvent) {
    event.preventDefault();
    if (!form) return;
    try {
      const { __typename, updatedAt, ...clean } = form as any;
      await save({ variables: { input: { ...clean, company: clean.company || null, street2: clean.street2 || null, region: clean.region || null, phone: clean.phone || null } } });
      setForm(null);
      setMessage({ ok: true, text: 'Address saved.' });
    } catch (failure) {
      setMessage({ ok: false, text: failure instanceof Error ? failure.message : 'Not saved.' });
    }
  }

  return (
    <section className="card p-6" data-testid="postal-address-card">
      <h2 className="mb-1 flex items-center gap-2 font-semibold text-gray-900"><MapPin className="h-4 w-4 text-primary-600" /> Postal address</h2>
      <p className="mb-4 text-sm text-gray-500">Private - only you see it, and our staff for your orders. We fill it in when you order, and you confirm it or enter another address.</p>
      {loading && !data ? (
        <div className="h-16 animate-pulse rounded bg-gray-100" />
      ) : form ? (
        <form onSubmit={onSave} className="grid gap-3 sm:grid-cols-2">
          {input('firstName', 'First name', { autoComplete: 'given-name', required: true })}
          {input('lastName', 'Last name', { autoComplete: 'family-name', required: true })}
          <div className="sm:col-span-2">{input('company', 'Company (optional)', { autoComplete: 'organization' })}</div>
          <div className="sm:col-span-2">{input('street1', 'Street and number', { autoComplete: 'address-line1', required: true })}</div>
          <div className="sm:col-span-2">{input('street2', 'Apartment, floor, c/o (optional)', { autoComplete: 'address-line2' })}</div>
          {input('postalCode', form.country === 'US' ? 'ZIP code' : 'Postal code', { autoComplete: 'postal-code', required: true, maxLength: 12 })}
          {input('city', 'City', { autoComplete: 'address-level2', required: true })}
          {form.country === 'US' && input('region', 'State', { autoComplete: 'address-level1', required: true, placeholder: 'NY' })}
          <label className="block text-sm">
            <span className="font-medium text-gray-700">Country</span>
            <select id="postal-country" value={form.country} onChange={(event) => setForm({ ...form, country: event.target.value })} className="input mt-1 w-full" autoComplete="country">
              {ADDRESS_COUNTRIES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </select>
          </label>
          {input('phone', 'Phone (optional; carriers print it on labels)', { autoComplete: 'tel', inputMode: 'tel', maxLength: 30 })}
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <button type="submit" disabled={saving} className="btn-primary">{saving ? 'Saving…' : 'Save address'}</button>
            <button type="button" onClick={() => setForm(null)} className="btn-secondary">Cancel</button>
          </div>
        </form>
      ) : saved ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <address className="text-sm not-italic text-gray-700" data-testid="postal-address">
            {formatAddress(saved).map((line) => <div key={line}>{line}</div>)}
          </address>
          <div className="flex gap-2">
            <button type="button" onClick={edit} className="btn-secondary">Edit</button>
            <button
              type="button"
              onClick={async () => {
                await save({ variables: { input: null } });
                setMessage({ ok: true, text: 'Address deleted.' });
              }}
              className="btn-secondary"
            >
              Delete
            </button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={edit} className="btn-secondary">Add your address</button>
      )}
      {message && <p className={`mt-3 text-sm ${message.ok ? 'text-green-700' : 'text-red-700'}`} role="status">{message.text}</p>}
    </section>
  );
}
