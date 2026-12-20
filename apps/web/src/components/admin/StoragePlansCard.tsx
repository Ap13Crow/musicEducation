'use client';

import { useEffect, useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { CreditCard } from 'lucide-react';
import { formatMoney } from '@/lib/digitisation';

// Admin → Library use: the storage plans teachers can buy (extra space on
// top of the free space, monthly, CHF set here and converted at the ECB
// rate for EUR, USD and GBP) and the switch that puts them on sale. Keep it
// off until the capacity check and the off-site backup are done
// (docs/plans/teacher-recordings.md, step 5). Changes are audited; a price
// change applies to new plans and plan changes, not to running ones.

const PLANS = gql`
  query AdminStoragePlans {
    adminStoragePlans { onSale plans { id gigabytes priceChf prices { currency amountCents } } }
  }
`;
const SAVE = gql`
  mutation UpdateStoragePlans($plans: [StoragePlanInput!]!, $onSale: Boolean!) {
    updateStoragePlans(plans: $plans, onSale: $onSale) { onSale plans { id gigabytes priceChf prices { currency amountCents } } }
  }
`;

type Row = { id: string; gigabytes: string; priceChf: string };

export function StoragePlansCard() {
  const { data, error } = useQuery(PLANS, { fetchPolicy: 'cache-and-network' });
  const [save, { loading }] = useMutation(SAVE);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [onSale, setOnSale] = useState(false);
  const [message, setMessage] = useState('');
  const current = data?.adminStoragePlans;

  useEffect(() => {
    if (!current || rows) return;
    setRows(current.plans.map((plan: any) => ({ id: plan.id, gigabytes: String(plan.gigabytes), priceChf: String(plan.priceChf) })));
    setOnSale(current.onSale);
  }, [current, rows]);

  const update = (index: number, field: keyof Row, value: string) => setRows((list) => list!.map((row, i) => (i === index ? { ...row, [field]: value } : row)));

  return (
    <div className="card overflow-hidden p-0" data-testid="admin-storage-plans">
      <div className="flex flex-wrap items-baseline gap-2 border-b border-gray-100 p-4">
        <h3 className="flex flex-1 items-center gap-2 font-semibold"><CreditCard className="h-4 w-4 text-gray-500" /> Storage plans</h3>
        {current && (
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${current.onSale ? 'bg-green-50 text-green-800' : 'bg-gray-100 text-gray-700'}`}>
            {current.onSale ? 'On sale' : 'Not on sale'}
          </span>
        )}
      </div>
      <p className="px-4 pt-3 text-xs text-gray-500">
        Extra space for teachers on top of the free space, billed monthly. Prices are set in CHF; teachers pay in CHF, EUR, USD or GBP at today&rsquo;s
        ECB rate, rounded to a whole unit and fixed when their plan starts. Plans can go on sale only with a verified off-site backup and room on the disk (see Recording storage capacity above).
      </p>
      {error && <p className="p-4 text-sm text-red-700">{error.message}</p>}
      {rows && (
        <form
          className="space-y-3 p-4"
          onSubmit={async (event) => {
            event.preventDefault();
            setMessage('');
            try {
              const result = await save({
                variables: { plans: rows.map((row) => ({ id: row.id.trim(), gigabytes: Number(row.gigabytes), priceChf: Number(row.priceChf) })), onSale },
              });
              const saved = result.data.updateStoragePlans;
              setRows(saved.plans.map((plan: any) => ({ id: plan.id, gigabytes: String(plan.gigabytes), priceChf: String(plan.priceChf) })));
              setMessage('Saved.');
            } catch (failure) {
              setMessage(failure instanceof Error ? failure.message : 'Not saved.');
            }
          }}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-500">
                  <th className="pb-2 pr-3 font-medium">Plan id</th>
                  <th className="pb-2 pr-3 font-medium">Extra GB</th>
                  <th className="pb-2 pr-3 font-medium">CHF / month</th>
                  <th className="pb-2 pr-3 font-medium">Customers pay today</th>
                  <th className="pb-2 font-medium"><span className="sr-only">Remove</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => {
                  const saved = current?.plans.find((plan: any) => plan.id === row.id && String(plan.priceChf) === row.priceChf);
                  return (
                    <tr key={index} data-testid="admin-storage-plan-row">
                      <td className="py-1 pr-3"><input className="input w-24 py-1" value={row.id} onChange={(event) => update(index, 'id', event.target.value)} aria-label="Plan id" /></td>
                      <td className="py-1 pr-3"><input type="number" min={1} step={1} className="input w-24 py-1" value={row.gigabytes} onChange={(event) => update(index, 'gigabytes', event.target.value)} aria-label="Extra GB" /></td>
                      <td className="py-1 pr-3"><input type="number" min={1} step="0.05" className="input w-24 py-1" value={row.priceChf} onChange={(event) => update(index, 'priceChf', event.target.value)} aria-label="CHF per month" /></td>
                      <td className="py-1 pr-3 text-xs text-gray-600">
                        {saved ? saved.prices.map((price: any) => formatMoney(price.amountCents, price.currency)).join(' · ') : 'Save to see'}
                      </td>
                      <td className="py-1">
                        <button type="button" className="text-xs text-red-700 hover:underline" onClick={() => setRows(rows.filter((_, i) => i !== index))} disabled={rows.length <= 1}>Remove</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="text-sm text-primary-700 hover:underline" onClick={() => setRows([...rows, { id: '', gigabytes: '', priceChf: '' }])} disabled={rows.length >= 8}>
              Add a plan
            </button>
            <label className="flex items-center gap-2 text-sm text-gray-800">
              <input type="checkbox" checked={onSale} onChange={(event) => setOnSale(event.target.checked)} data-testid="storage-plans-on-sale" />
              On sale to teachers
            </label>
            <button type="submit" className="btn-primary ml-auto py-1.5 text-sm" disabled={loading}>Save plans</button>
          </div>
          {message && <p className="text-sm text-gray-700" role="status">{message}</p>}
        </form>
      )}
    </div>
  );
}
