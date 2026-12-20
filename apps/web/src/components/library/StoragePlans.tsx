'use client';

import { useEffect, useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { HardDrive } from 'lucide-react';
import { formatBytes, GB } from '@/lib/bytes';
import { formatMoney } from '@/lib/digitisation';
import { formatDay } from '@/components/library/RecordingActions';
import type { RecordingStorage } from '@/components/library/RecordingSpace';

// Storage plans for teachers (docs/plans/teacher-recordings.md step 3):
// more space for private recordings, on top of the free space, billed
// monthly by Stripe. The price is set in CHF and shown in the teacher's
// currency (CHF, EUR, USD or GBP), fixed when the plan starts. Shown only
// while plans are on sale (an admin switch), or when the teacher has one.

export const STORAGE_FIELDS = `
  usedBytes limitBytes freeBytes bonusBytes planBytes zipUrl
  largest { id title bytes }
  plan { plan gigabytes currency amountCents status active currentPeriodEnd cancelAtPeriodEnd }
  grace { overQuotaSince deleteOn overBytes }
`;

const OFFER = gql`
  query StoragePlanOffer($currency: String!) {
    storagePlanOffer(currency: $currency) { onSale currency plans { id gigabytes currency amountCents } }
  }
`;
const CHECKOUT = gql`
  mutation StartStoragePlanCheckout($planId: ID!, $currency: String!) {
    startStoragePlanCheckout(planId: $planId, currency: $currency) { checkoutUrl }
  }
`;
const CHANGE = gql`
  mutation ChangeStoragePlan($planId: ID!) { changeStoragePlan(planId: $planId) { ${STORAGE_FIELDS} } }
`;
const AUTO_RENEW = gql`
  mutation SetStoragePlanAutoRenew($autoRenew: Boolean!) { setStoragePlanAutoRenew(autoRenew: $autoRenew) { ${STORAGE_FIELDS} } }
`;

export const STORAGE_CURRENCIES = ['CHF', 'EUR', 'USD', 'GBP'] as const;

// A first guess from the browser; the teacher can change it.
export function guessCurrency(languages: readonly string[]): string {
  for (const language of languages) {
    const region = language.split('-')[1]?.toUpperCase();
    if (region === 'CH' || region === 'LI') return 'CHF';
    if (region === 'GB') return 'GBP';
    if (region === 'US') return 'USD';
    if (region && ['DE', 'AT', 'FR', 'BE', 'NL', 'LU', 'IT', 'ES', 'PT', 'IE', 'FI'].includes(region)) return 'EUR';
  }
  return 'CHF';
}

type Plan = { id: string; gigabytes: number; currency: string; amountCents: number };

export function StoragePlans({ storage, onChanged }: { storage: RecordingStorage; onChanged(): void }) {
  const current = storage.plan?.active ? storage.plan : null;
  const [currency, setCurrency] = useState<string>('CHF');
  useEffect(() => {
    if (typeof navigator !== 'undefined') setCurrency(guessCurrency(navigator.languages ?? [navigator.language]));
  }, []);
  const shownCurrency = current?.currency ?? currency;
  const { data } = useQuery(OFFER, { variables: { currency: shownCurrency }, fetchPolicy: 'cache-and-network' });
  const [checkout] = useMutation(CHECKOUT);
  const [change] = useMutation(CHANGE);
  const [autoRenew] = useMutation(AUTO_RENEW);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [changing, setChanging] = useState(false);

  const offer = data?.storagePlanOffer;
  if (!offer || (!offer.onSale && !current)) return null;
  const plans: Plan[] = offer.plans ?? [];
  const baseBytes = storage.freeBytes + storage.bonusBytes;

  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key);
    setMessage('');
    try {
      await action();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(null);
    }
  };

  const buy = (plan: Plan) =>
    run(plan.id, async () => {
      const result = await checkout({ variables: { planId: plan.id, currency: shownCurrency } });
      window.location.assign(result.data.startStoragePlanCheckout.checkoutUrl);
    });

  const switchTo = (plan: Plan) =>
    run(plan.id, async () => {
      await change({ variables: { planId: plan.id } });
      setChanging(false);
      setMessage(`Your plan is now +${plan.gigabytes} GB. Stripe settles the difference on your next invoice.`);
      onChanged();
    });

  const setRenew = (renew: boolean) =>
    run('renew', async () => {
      await autoRenew({ variables: { autoRenew: renew } });
      onChanged();
    });

  const planCards = (action: (plan: Plan) => void, label: string) => (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="storage-plan-list">
      {plans.filter((plan) => plan.id !== current?.plan).map((plan) => {
        const fits = storage.usedBytes <= baseBytes + plan.gigabytes * GB;
        return (
          <li key={plan.id} className="flex flex-col rounded-xl border border-gray-200 p-4" data-testid="storage-plan">
            <p className="text-lg font-semibold text-ink">+{plan.gigabytes} GB</p>
            <p className="text-xs text-gray-500">{formatBytes(baseBytes + plan.gigabytes * GB)} in all</p>
            <p className="mt-2 text-sm text-gray-800">{formatMoney(plan.amountCents, plan.currency)} a month</p>
            <button
              type="button"
              className="btn-secondary mt-3 py-1.5 text-sm"
              disabled={busy !== null || !fits}
              title={fits ? undefined : 'Your private recordings need more space than this plan gives.'}
              onClick={() => action(plan)}
            >
              {busy === plan.id ? 'One moment…' : label}
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <section className="card space-y-4 p-5" data-testid="storage-plans" aria-labelledby="storage-plans-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="storage-plans-title" className="flex items-center gap-2 text-base font-semibold text-ink">
          <HardDrive className="h-4 w-4 text-gray-500" /> {current ? 'Your storage plan' : 'More space for private recordings'}
        </h2>
        {!current && (
          <label className="flex items-center gap-2 text-sm text-gray-600">
            Currency
            <select className="input w-auto py-1" value={currency} onChange={(event) => setCurrency(event.target.value)} data-testid="storage-currency">
              {STORAGE_CURRENCIES.map((code) => <option key={code} value={code}>{code}</option>)}
            </select>
          </label>
        )}
      </div>

      {current ? (
        <div className="space-y-3">
          <p className="text-sm text-gray-800" data-testid="storage-plan-current">
            +{current.gigabytes} GB for {formatMoney(current.amountCents, current.currency)} a month ·{' '}
            {current.cancelAtPeriodEnd ? `ends on ${formatDay(current.currentPeriodEnd)}` : `renews on ${formatDay(current.currentPeriodEnd)}`}
            {current.status === 'past_due' && <span className="ml-2 font-medium text-amber-700">Payment overdue - please update your card with Stripe.</span>}
          </p>
          {current.cancelAtPeriodEnd && storage.usedBytes > baseBytes && (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">
              After {formatDay(current.currentPeriodEnd)} your private recordings will be {formatBytes(storage.usedBytes - baseBytes)} above your free{' '}
              {formatBytes(baseBytes)}. You then have 10 days to download them, delete or publish some, before the newest are deleted.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {offer.onSale && !current.cancelAtPeriodEnd && (
              <button type="button" className="btn-secondary py-1.5 text-sm" onClick={() => setChanging(!changing)} aria-expanded={changing}>
                Change plan
              </button>
            )}
            {current.cancelAtPeriodEnd ? (
              <button type="button" className="btn-primary py-1.5 text-sm" disabled={busy !== null} onClick={() => setRenew(true)}>
                Keep my plan
              </button>
            ) : (
              <button type="button" className="py-1.5 text-sm text-red-700 hover:underline" disabled={busy !== null} onClick={() => setRenew(false)}>
                Cancel plan
              </button>
            )}
          </div>
          {changing && planCards(switchTo, 'Switch')}
        </div>
      ) : (
        <>
          <p className="text-sm text-gray-600">
            On top of your free {formatBytes(storage.freeBytes)}. Billed monthly by Stripe; cancel any time, the space stays until the end of the month you paid for.
          </p>
          {planCards(buy, 'Choose')}
        </>
      )}
      {message && <p className="text-sm text-gray-700" role="status">{message}</p>}
    </section>
  );
}
