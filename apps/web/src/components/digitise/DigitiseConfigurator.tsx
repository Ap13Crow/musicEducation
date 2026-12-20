'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { gql, useQuery } from '@apollo/client';
import { useSession } from 'next-auth/react';
import {
  ArrowLeft, CassetteTape, Check, ChevronUp, Disc, Disc3, Gift, Lock, Minus, Package, Plus, Recycle, RotateCcw, Sparkles, Truck, Usb, Wand2, X,
} from 'lucide-react';
import { hasRole } from '@/lib/roles';
import { MY_POSTAL_ADDRESS } from '@/components/profile/PostalAddressCard';
import { DIGITISE_DRAFT_KEY as DRAFT_KEY, formatMoney, policySlug, type DigitiseCounts, type DigitiseDraft } from '@/lib/digitisation';

// "Digitise your records" - the public configurator of the digitisation
// service (docs/plans/digitisation-service.md, slice 2). Anyone may build a
// basket and see the exact price; checkout (account, pickup, payment) is
// the next step. The selection is kept on this device, so it survives
// signing in or creating an account.
//
// Used twice: as the "Digitise your records" tab of /library (embedded, no
// page chrome - the visitor stays on the Library page) and as the
// standalone page /library/digitise for direct links and search engines.

const GET_OFFER = gql`
  query DigitisationOffer {
    digitisationOffer {
      priceVersionId enabled
      countries { code name currency }
      skus { sku kind label description appliesTo prices { currency amountCents } }
      rules { discountTiers { minItems percent } }
    }
  }
`;

const GET_POLICIES = gql`
  query DigitisationPolicies { digitisationPolicies { id kind title } }
`;

const GET_QUOTE = gql`
  query DigitisationQuote($input: DigitisationQuoteInput!) {
    digitisationQuote(input: $input) {
      priceVersionId currency itemCount discountPercent discountCents totalCents unavailable
      lines { sku label quantity unitCents totalCents discountable }
      nextTier { minItems percent itemsToGo }
    }
  }
`;

type Counts = DigitiseCounts;

const EMPTY: Counts = { quantity: 0, restoration: 0, remaster: 0, long: 0 };
const MEDIA_ICONS: Record<string, any> = { CASSETTE: CassetteTape, VINYL_LP: Disc3, VINYL_SINGLE: Disc3, SHELLAC_78: Disc3, AUDIO_CD: Disc };
const MAX = 500;
// CD copies are a keepsake, not mass copying (the API enforces the same limit).
const MAX_CD_COPIES = 10;

function guessCountry(): string {
  if (typeof navigator === 'undefined') return 'US';
  const lang = navigator.language || 'en-US';
  if (/-CH$/i.test(lang)) return 'CH';
  if (/-GB$/i.test(lang)) return 'GB';
  if (/^fr/i.test(lang)) return 'FR';
  if (/^de/i.test(lang)) return 'DE';
  return 'US';
}

function Stepper({ value, onChange, max = MAX, label }: { value: number; onChange(next: number): void; max?: number; label: string }) {
  const set = (next: number) => onChange(Math.min(Math.max(Math.trunc(next) || 0, 0), max));
  return (
    <div className="inline-flex items-center rounded-lg border border-gray-300 bg-white">
      <button type="button" aria-label={`Fewer: ${label}`} onClick={() => set(value - 1)} disabled={value <= 0} className="flex h-10 w-10 items-center justify-center text-gray-600 hover:text-primary-700 disabled:opacity-30">
        <Minus className="h-4 w-4" />
      </button>
      <input
        aria-label={label}
        inputMode="numeric"
        value={value}
        onChange={(event) => set(Number(event.target.value.replace(/\D/g, '')))}
        className="h-10 w-12 border-x border-gray-200 text-center text-sm font-semibold tabular-nums focus:outline-none"
      />
      <button type="button" aria-label={`More: ${label}`} onClick={() => set(value + 1)} disabled={value >= max} className="flex h-10 w-10 items-center justify-center text-gray-600 hover:text-primary-700 disabled:opacity-30">
        <Plus className="h-4 w-4" />
      </button>
    </div>
  );
}

const STEPS = [
  { icon: Package, title: 'Choose', text: 'Tell us what you have. You see the exact price right away.' },
  { icon: Truck, title: 'Send your parcel', text: 'Print the prepaid label we send you and drop the parcel off at a carrier point near you.' },
  { icon: Wand2, title: 'We digitise', text: 'Careful transfer in our studio, with restoration and mastering if you like.' },
  { icon: Lock, title: 'Listen privately', text: 'Your recordings appear in your Library, visible only to you. Download them any time.' },
];

// One column layout for the whole page: the main column and the 22rem order
// summary. The steps row uses the same template (three steps share the main
// column, the fourth sits above the summary) and the same gap, and the
// questions sit in the main column under the form - so every block lines up
// at any width, on the page and inside the Library tab. On phones the order
// is not part of the page flow: a bar fixed to the bottom of the screen shows
// the total and opens the full order as a sheet.
const PAGE_GRID = 'lg:grid lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-8';
const STEPS_GRID = 'grid gap-4 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_22rem] lg:gap-8';

const FAQ = [
  {
    q: 'Who can hear my recordings?',
    a: 'Only you. They are stored privately in your Library account, like a personal folder. You can download them, and later ask us to share a recording publicly if its copyright allows.',
  },
  {
    q: 'How do I send my recordings?',
    a: 'You choose at checkout. With our prepaid label, you get the label by e-mail and on your order page after payment: print it, stick it on the box and hand the parcel in at a drop-off point near you; shipping is charged at the carrier price shown at checkout, and from abroad we prepare the customs papers. Or send the parcel with a carrier of your choice: you get our address and pay the carrier directly, and from abroad you handle export, import and their charges yourself. Where our label is not available yet, checkout offers your own carrier.',
  },
  {
    q: 'What do I get?',
    a: 'A high-resolution archive master (24-bit/96 kHz), FLAC and MP3 files split into tracks with names, plus noise-reduced listening versions in the player.',
  },
  {
    q: 'What happens to my originals?',
    a: 'You choose: we send them back to you, or we pass them on for reuse or recycle them responsibly and you save the return postage. Checkout shows which options are available for your country.',
  },
  {
    q: 'Can I get a USB stick or CD copies?',
    a: 'Yes, in Switzerland. From other countries your recordings are delivered as downloads for now - always in full quality.',
  },
  {
    q: 'Where can I send from?',
    a: 'From Switzerland, Germany, France, the United Kingdom and the United States. Prices are in your local currency.',
  },
];

export function DigitiseConfigurator({ embedded = false }: { embedded?: boolean }) {
  const { data: session, status } = useSession();
  const isAdmin = hasRole((session as any)?.roles, 'ADMIN');
  const { data: offerData, loading: offerLoading, error: offerError } = useQuery(GET_OFFER);
  const { data: policyData } = useQuery(GET_POLICIES);
  // Signed in with a saved address: the order starts in its country.
  const { data: savedAddressData } = useQuery(MY_POSTAL_ADDRESS, { skip: status !== 'authenticated' });
  const savedCountry: string | undefined = savedAddressData?.myPostalAddress?.country;
  const policies: any[] = policyData?.digitisationPolicies ?? [];
  const offer = offerData?.digitisationOffer;

  const [draft, setDraft] = useState<DigitiseDraft | null>(null);
  const [orderOpen, setOrderOpen] = useState(false);
  // Restore the visitor's selection (or start fresh) once in the browser.
  useEffect(() => {
    let restored: DigitiseDraft | null = null;
    try {
      restored = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null');
    } catch {
      restored = null;
    }
    const next = { country: guessCountry(), media: {}, usbStick: false, cdCopies: 0, originals: 'RETURN' as const, ...(restored ?? {}) };
    setDraft({ ...next, cdCopies: Math.min(Math.max(next.cdCopies || 0, 0), MAX_CD_COPIES) });
    setRestoredCountry(Boolean(restored?.country));
  }, []);
  // A selection saved earlier keeps its country; a new one starts in the
  // country of the saved address (checkout asks to confirm the address).
  const [restoredCountry, setRestoredCountry] = useState(true);
  useEffect(() => {
    if (restoredCountry || !savedCountry || !offerData?.digitisationOffer?.countries?.some((country: any) => country.code === savedCountry)) return;
    setDraft((current) => (current ? { ...current, country: savedCountry } : current));
    setRestoredCountry(true);
  }, [savedCountry, restoredCountry, offerData]);
  useEffect(() => {
    if (draft) localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  }, [draft]);

  const update = (patch: Partial<DigitiseDraft>) => setDraft((current) => (current ? { ...current, ...patch } : current));
  const setMedia = (sku: string, patch: Partial<Counts>) =>
    setDraft((current) => {
      if (!current) return current;
      const next = { ...EMPTY, ...current.media[sku], ...patch };
      // Options never exceed the number of items.
      next.restoration = Math.min(next.restoration, next.quantity);
      next.remaster = Math.min(next.remaster, next.quantity);
      next.long = Math.min(next.long, next.quantity);
      return { ...current, media: { ...current.media, [sku]: next } };
    });

  const currency = offer?.countries.find((country: any) => country.code === draft?.country)?.currency ?? 'USD';
  const mediaSkus = (offer?.skus ?? []).filter((sku: any) => sku.kind === 'MEDIA' && sku.prices.some((price: any) => price.currency === currency));
  const priceOf = (code: string) => offer?.skus.find((sku: any) => sku.sku === code)?.prices.find((price: any) => price.currency === currency)?.amountCents;
  const itemOptions = (offer?.skus ?? []).filter((sku: any) => sku.kind === 'ITEM_OPTION' && priceOf(sku.sku) !== undefined);
  const longOption = offer?.skus.find((sku: any) => sku.sku === 'CASSETTE_LONG');
  const customHour = priceOf('CUSTOM_HOUR');
  // Every parcel goes to our Swiss studio. Across a border delivery is
  // digital-only (no USB stick or CD copies) until customs is confirmed -
  // the server refuses them too.
  const physicalCopies = draft?.country === 'CH';

  // Debounced quote input: only media the price list offers, only non-zero lines.
  const quoteInput = useMemo(() => {
    if (!draft) return null;
    const lines = Object.entries(draft.media)
      .filter(([sku, counts]) => counts.quantity > 0 && mediaSkus.some((entry: any) => entry.sku === sku))
      .map(([sku, counts]) => ({ sku, quantity: counts.quantity, restoration: counts.restoration, remaster: counts.remaster, long: counts.long }));
    if (lines.length === 0) return null;
    return { country: draft.country, lines, usbStick: physicalCopies && draft.usbStick, cdCopies: physicalCopies ? draft.cdCopies : 0 };
  }, [draft, mediaSkus, physicalCopies]);
  const [debounced, setDebounced] = useState(quoteInput);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(quoteInput), 250);
    return () => clearTimeout(timer);
  }, [JSON.stringify(quoteInput)]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data: quoteData, loading: quoteLoading, previousData } = useQuery(GET_QUOTE, {
    variables: { input: debounced },
    skip: !debounced,
  });
  const quote = debounced ? (quoteData ?? previousData)?.digitisationQuote : null;

  const comingSoon = offer && !offer.enabled && !isAdmin && status !== 'loading';

  if (offerError) {
    const message = <p className="text-gray-600">The digitisation service can&rsquo;t be loaded right now. Please try again shortly.</p>;
    return embedded ? message : <main className="mx-auto box-content max-w-6xl px-6 py-16">{message}</main>;
  }

  if (comingSoon) {
    const soon = (
      <>
        <Disc3 className="mx-auto mb-4 h-12 w-12 text-primary-600" />
        <h2 className="text-3xl font-bold text-ink">Digitise your cassettes, CDs and records</h2>
        <p className="mt-4 text-muted">This service opens soon. Send us your recordings with a prepaid label - we digitise them with care and keep them privately in your Library.</p>
      </>
    );
    return embedded ? (
      <div className="card mx-auto max-w-3xl p-10 text-center">{soon}</div>
    ) : (
      <main className="mx-auto box-content max-w-3xl px-6 py-20 text-center">
        {soon}
        <Link href="/library" className="btn-secondary mt-8">Back to the Library</Link>
      </main>
    );
  }

  const previewNotice = offer && !offer.enabled && isAdmin && (
    <p className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900">
      Preview for admins - visitors see &ldquo;opens soon&rdquo; until the service is switched on in Admin → Digitisation.
    </p>
  );
  const steps = (
    <ol className={`${STEPS_GRID} ${embedded ? '' : 'mt-8'}`}>
      {STEPS.map((step, index) => (
        <li key={step.title} data-testid={`digitise-step-${index + 1}`} className={`flex gap-3 rounded-xl border border-line p-4 ${embedded ? 'bg-white' : 'bg-surface'}`}>
          <step.icon className="mt-0.5 h-5 w-5 shrink-0 text-primary-600" />
          <div>
            <p className="text-sm font-semibold text-ink">{index + 1}. {step.title}</p>
            <p className="mt-1 text-sm text-muted">{step.text}</p>
          </div>
        </li>
      ))}
    </ol>
  );

  // Inside the Library tab the Library header is already on screen, so the
  // service gets a short intro instead of its own header band.
  const header = embedded ? (
    <div className="mb-8">
      {previewNotice}
      <h2 className="mb-2 text-2xl font-bold text-ink">Digitise your cassettes, CDs and records</h2>
      <p className="mb-6 max-w-3xl text-muted">
        Send us your originals with a prepaid label - we transfer them with care in our studio and keep the recordings privately in your
        Library. Then we send the originals back - or pass them on, if you prefer.
      </p>
      {steps}
    </div>
  ) : (
    <div className="border-b border-gray-200 bg-white px-6 py-10">
      <div className="mx-auto max-w-6xl">
        <Link href="/library?tab=digitise" className="mb-4 flex w-fit items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
          <ArrowLeft className="h-4 w-4" /> Library
        </Link>
        {previewNotice}
        {status === 'authenticated' && (
          <Link href="/library?tab=orders" className="float-right text-sm font-medium text-primary-700 hover:underline">My orders</Link>
        )}
        <p className="mb-3 inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700">
          <Disc3 className="h-3.5 w-3.5" /> Digitisation service
        </p>
        <h1 className="mb-3 text-3xl font-bold text-ink sm:text-4xl">Digitise your cassettes, CDs and records</h1>
        <p className="max-w-3xl text-muted">
          Send us your originals with a prepaid label - we transfer them with care in our studio and keep the recordings privately in your
          Library. Then we send the originals back - or pass them on, if you prefer.
        </p>
        {steps}
      </div>
    </div>
  );

  const summaryContent = (variant: 'desktop' | 'mobile') => (
    <>
      {variant === 'desktop' && <h2 className="text-lg font-semibold text-ink">Your order</h2>}
      {!quote ? (
        <p className="text-sm text-muted">Add cassettes, records or CDs to see your price.</p>
      ) : (
        <>
          <ul className="space-y-1.5 text-sm">
            {quote.lines.map((line: any) => (
              <li key={line.sku} className="flex justify-between gap-3">
                <span className="text-gray-700">{line.quantity > 1 ? `${line.quantity} × ` : ''}{line.label}</span>
                <span className="tabular-nums text-gray-900">{formatMoney(line.totalCents, quote.currency)}</span>
              </li>
            ))}
            {quote.discountCents > 0 && (
              <li className="flex justify-between gap-3 text-emerald-700">
                <span>Volume discount ({quote.discountPercent}%)</span>
                <span className="tabular-nums">−{formatMoney(quote.discountCents, quote.currency)}</span>
              </li>
            )}
          </ul>
          <div className={`flex items-baseline justify-between border-t border-gray-100 pt-3 ${quoteLoading ? 'opacity-60' : ''}`}>
            <span className="font-semibold text-ink">Service total</span>
            <span className="text-xl font-bold tabular-nums text-ink" data-testid={variant === 'desktop' ? 'digitise-total' : 'digitise-total-mobile'}>{formatMoney(quote.totalCents, quote.currency)}</span>
          </div>
          {quote.nextTier && (
            <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
              Add {quote.nextTier.itemsToGo} more item{quote.nextTier.itemsToGo === 1 ? '' : 's'} for {quote.nextTier.percent}% off the service.
            </p>
          )}
          <p className="text-xs text-muted">
            At checkout you choose how your parcel travels{draft?.originals === 'RETURN' ? ' each way' : ''}: our prepaid label, with the postage shown for your address, or a carrier of your choice.
            {['FR', 'DE', 'GB', 'US'].includes(draft?.country ?? '') && ' From abroad: with our label we prepare the customs papers and show any import charges at checkout; with your own carrier you handle export, import and their charges yourself.'}
          </p>
        </>
      )}
      {quote ? (
        <Link href="/library/digitise/checkout" className="btn-primary flex w-full justify-center" data-testid={variant === 'desktop' ? 'digitise-continue' : 'digitise-continue-mobile'}>
          Continue to checkout
        </Link>
      ) : (
        <button type="button" disabled className="btn-primary w-full">Continue to checkout</button>
      )}
      <p className="text-center text-xs text-muted">Your selection is saved on this device.</p>
    </>
  );

  const questions = (
        <section className="pt-6" aria-labelledby="digitise-questions-title" data-testid="digitise-questions">
          <h2 id="digitise-questions-title" className="mb-4 text-2xl font-bold text-ink">Questions</h2>
          <div className="divide-y divide-gray-200 rounded-xl border border-gray-200 bg-white">
            {FAQ.map((entry) => (
              <details key={entry.q} className="group px-5 py-4">
                <summary className="cursor-pointer list-none font-medium text-ink">{entry.q}</summary>
                <p className="mt-2 text-sm leading-relaxed text-muted">{entry.a}</p>
              </details>
            ))}
          </div>
          <p className="mt-6 text-sm text-muted">
            Another question? <Link href="/support/new" className="text-primary-700 underline">Ask us</Link> - we answer within one working day.
          </p>
          {policies.length > 0 && (
            <nav className="mt-6 flex flex-wrap gap-x-5 gap-y-2 text-sm" aria-label="Terms and policies">
              {policies.map((policy) => (
                <Link key={policy.id} href={`/library/digitise/policies/${policySlug(policy.kind)}`} className="text-primary-700 hover:underline">
                  {policy.title}
                </Link>
              ))}
            </nav>
          )}
        </section>
  );

  const body = (
      <>
        {(offerLoading || !draft) && !offer ? (
          <p className="text-gray-500">Loading prices…</p>
        ) : offer && draft ? (
          <div className={PAGE_GRID}>
            <div className="space-y-6" data-testid="digitise-main">
              {/* Country */}
              <div className="card p-5">
                <label htmlFor="country" className="text-sm font-semibold text-ink">Where are you sending from?</label>
                <select
                  id="country"
                  value={draft.country}
                  onChange={(event) => update({ country: event.target.value })}
                  className="input mt-2 max-w-sm"
                >
                  {offer.countries.map((country: any) => (
                    <option key={country.code} value={country.code}>{country.name} ({country.currency})</option>
                  ))}
                </select>
              </div>

              {/* Media */}
              <div className="card divide-y divide-gray-100">
                <h2 className="px-5 pt-5 pb-3 text-lg font-semibold text-ink">What would you like digitised?</h2>
                {mediaSkus.map((sku: any) => {
                  const counts = { ...EMPTY, ...draft.media[sku.sku] };
                  const Icon = MEDIA_ICONS[sku.sku] ?? Disc3;
                  const unit = priceOf(sku.sku);
                  return (
                    <div key={sku.sku} className="px-5 py-4" data-testid={`media-${sku.sku}`}>
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-3">
                          <Icon className="mt-0.5 h-6 w-6 shrink-0 text-primary-600" />
                          <div>
                            <p className="font-medium text-ink">{sku.label}</p>
                            <p className="text-sm text-muted">{sku.description}</p>
                            {unit !== undefined && <p className="mt-0.5 text-sm font-medium text-primary-700">{formatMoney(unit, currency)} each</p>}
                          </div>
                        </div>
                        <div className="ml-9 sm:ml-0">
                          <Stepper label={sku.label} value={counts.quantity} onChange={(quantity) => setMedia(sku.sku, { quantity })} />
                        </div>
                      </div>
                      {counts.quantity > 0 && (
                        <div className="mt-4 space-y-3 rounded-lg bg-surface p-3 sm:ml-9">
                          {sku.sku === 'CASSETTE' && longOption && priceOf('CASSETTE_LONG') !== undefined && (
                            <OptionRow
                              title={longOption.label}
                              detail={`+${formatMoney(priceOf('CASSETTE_LONG')!, currency)} each`}
                              value={counts.long}
                              max={counts.quantity}
                              onChange={(long) => setMedia(sku.sku, { long })}
                            />
                          )}
                          {itemOptions.map((option: any) => (
                            <OptionRow
                              key={option.sku}
                              title={option.label}
                              detail={`${option.description} +${formatMoney(priceOf(option.sku)!, currency)} each`}
                              value={option.sku === 'RESTORATION' ? counts.restoration : counts.remaster}
                              max={counts.quantity}
                              onChange={(value) => setMedia(sku.sku, option.sku === 'RESTORATION' ? { restoration: value } : { remaster: value })}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Extras */}
              <div className="card space-y-4 p-5">
                <h2 className="text-lg font-semibold text-ink">Extras</h2>
                <p className="flex items-start gap-3 text-sm text-gray-700">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                  <span>Included: archive master, FLAC and MP3 files, download, private Library folder.</span>
                </p>
                {!physicalCopies && (priceOf('USB_STICK') !== undefined || priceOf('CD_COPY') !== undefined) && (
                  <p className="flex items-start gap-3 text-sm text-muted">
                    <Usb className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
                    <span>USB sticks and CD copies are available in Switzerland only for now. Your recordings are always ready to download.</span>
                  </p>
                )}
                {physicalCopies && priceOf('USB_STICK') !== undefined && (
                  <label className="flex cursor-pointer items-start gap-3">
                    <input type="checkbox" checked={draft.usbStick} onChange={(event) => update({ usbStick: event.target.checked })} className="mt-0.5 h-4 w-4 shrink-0" />
                    <span className="text-sm">
                      <span className="block font-medium text-ink">USB stick with all files</span>
                      <span className="block text-muted">Sent with your originals. +{formatMoney(priceOf('USB_STICK')!, currency)}</span>
                    </span>
                  </label>
                )}
                {physicalCopies && priceOf('CD_COPY') !== undefined && (
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <label className="flex cursor-pointer items-start gap-3">
                      <input
                        type="checkbox"
                        checked={draft.cdCopies > 0}
                        onChange={(event) => update({ cdCopies: event.target.checked ? 1 : 0 })}
                        className="mt-0.5 h-4 w-4 shrink-0"
                      />
                      <span className="text-sm">
                        <span className="block font-medium text-ink">Audio CD copies</span>
                        <span className="block text-muted">Sent with your originals, up to {MAX_CD_COPIES} copies. +{formatMoney(priceOf('CD_COPY')!, currency)} per disc</span>
                      </span>
                    </label>
                    {draft.cdCopies > 0 && (
                      <Stepper
                        label="Audio CD copies"
                        value={draft.cdCopies}
                        max={MAX_CD_COPIES}
                        onChange={(cdCopies) => update({ cdCopies: Math.max(cdCopies, 1) })}
                      />
                    )}
                  </div>
                )}
                {customHour !== undefined && (
                  <p className="flex items-start gap-3 text-sm text-muted">
                    <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-primary-600" />
                    <span>Something special - reel tapes, a damaged disc, a full album production? Custom studio work is {formatMoney(customHour, currency)} per hour, quoted on request.</span>
                  </p>
                )}
              </div>

              {/* Originals */}
              <fieldset className="card space-y-3 p-5">
                <legend className="sr-only">Your originals</legend>
                <h2 className="text-lg font-semibold text-ink">Your originals afterwards</h2>
                {([
                  { value: 'RETURN', icon: RotateCcw, title: 'Send them back to me', text: 'Return postage is added at checkout.' },
                  { value: 'DONATE', icon: Gift, title: 'Pass them on for reuse', text: 'No return postage. We find them a new home.' },
                  { value: 'DISPOSE', icon: Recycle, title: 'Recycle them', text: 'No return postage. Disposed of responsibly.' },
                ] as const).map((choice) => (
                  <label key={choice.value} className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${draft.originals === choice.value ? 'border-primary-500 bg-primary-50' : 'border-gray-200'}`}>
                    <input type="radio" name="originals" value={choice.value} checked={draft.originals === choice.value} onChange={() => update({ originals: choice.value })} className="mt-0.5 h-4 w-4 shrink-0" />
                    <choice.icon className="mt-0.5 h-4 w-4 shrink-0 text-primary-600" />
                    <span className="text-sm">
                      <span className="block font-medium text-ink">{choice.title}</span>
                      <span className="block text-muted">{choice.text}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </div>

            {/* Summary: a column on large screens, a bottom bar + sheet on phones */}
            <aside className="hidden lg:row-span-2 lg:block" data-testid="digitise-summary-column">
              <div className="card space-y-4 p-5 lg:sticky lg:top-20" data-testid="digitise-summary">
                {summaryContent('desktop')}
              </div>
            </aside>

            <div className="mt-6 lg:col-start-1 lg:mt-0">{questions}</div>

            <MobileOrderBar
              open={orderOpen}
              onOpenChange={setOrderOpen}
              itemCount={quote?.itemCount ?? 0}
              total={quote ? formatMoney(quote.totalCents, quote.currency) : null}
            >
              {summaryContent('mobile')}
            </MobileOrderBar>
          </div>
        ) : null}

        {!(offer && draft) && questions}
      </>
  );

  if (embedded) {
    return (
      <div data-testid="digitise-embedded">
        {header}
        {body}
      </div>
    );
  }
  return (
    <main className="min-h-screen bg-gray-50">
      {header}
      <section className="mx-auto box-content max-w-6xl px-6 py-10">{body}</section>
    </main>
  );
}

function OptionRow({ title, detail, value, max, onChange }: { title: string; detail: string; value: number; max: number; onChange(next: number): void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <span className="min-w-0 text-sm">
        <span className="block font-medium text-ink">{title}</span>
        <span className="text-muted">{detail}</span>
      </span>
      <div className="flex items-center gap-2">
        {max > 1 && (
          <button type="button" onClick={() => onChange(value === max ? 0 : max)} className="text-xs font-medium text-primary-700 hover:underline">
            {value === max ? 'None' : 'All'}
          </button>
        )}
        <Stepper label={title} value={value} max={max} onChange={onChange} />
      </div>
    </div>
  );
}

// Phones: the order stays in reach at the bottom of the screen - item count,
// total and checkout - and opens the full order as a sheet. Never part of the
// page flow, so it can not end up below the questions or the footer.
function MobileOrderBar({ open, onOpenChange, itemCount, total, children }: {
  open: boolean;
  onOpenChange(open: boolean): void;
  itemCount: number;
  total: string | null;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onOpenChange(false); };
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => { document.body.style.overflow = previous; window.removeEventListener('keydown', onKey); };
  }, [open, onOpenChange]);

  // Tell the site footer how much room the bar takes at the bottom of the
  // screen (0 from lg, where the bar is hidden), so its end stays visible.
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const root = document.documentElement;
    const update = () => root.style.setProperty('--fixed-bottom-bar', `${bar.offsetHeight}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    window.addEventListener('resize', update);
    return () => { observer.disconnect(); window.removeEventListener('resize', update); root.style.removeProperty('--fixed-bottom-bar'); };
  }, []);

  return (
    <div className="lg:hidden">
      {open && (
        <div className="fixed inset-0 z-40 bg-black/40" aria-hidden="true" onClick={() => onOpenChange(false)} />
      )}
      <div
        ref={barRef}
        className="fixed inset-x-0 bottom-0 z-50 border-t border-line bg-white shadow-[0_-4px_16px_rgba(0,0,0,0.08)]"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
        data-testid="digitise-order-bar"
      >
        {open && (
          <div id="digitise-order-sheet" role="dialog" aria-modal="true" aria-label="Your order" className="max-h-[70vh] overflow-y-auto px-4 pb-2 pt-4" data-testid="digitise-summary-sheet">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-lg font-semibold text-ink">Your order</h2>
              <button type="button" onClick={() => onOpenChange(false)} className="rounded-full p-1.5 text-muted hover:bg-gray-100" aria-label="Close order">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="space-y-4">{children}</div>
          </div>
        )}
        {!open && (
          <div className="flex items-center gap-3 px-4 py-3">
            <button
              type="button"
              onClick={() => onOpenChange(true)}
              aria-expanded={open}
              aria-controls="digitise-order-sheet"
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
              data-testid="digitise-order-toggle"
            >
              <ChevronUp className="h-5 w-5 shrink-0 text-primary-700" />
              <span className="min-w-0">
                <span className="block text-xs text-muted">
                  Your order{itemCount > 0 ? ` · ${itemCount} item${itemCount === 1 ? '' : 's'}` : ''}
                </span>
                <span className="block truncate font-semibold tabular-nums text-ink">{total ?? 'Add items to see your price'}</span>
              </span>
            </button>
            {total ? (
              <Link href="/library/digitise/checkout" className="btn-primary shrink-0" data-testid="digitise-continue-bar">Checkout</Link>
            ) : (
              <button type="button" disabled className="btn-primary shrink-0">Checkout</button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
