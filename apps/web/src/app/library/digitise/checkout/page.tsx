'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { gql, useMutation, useQuery } from '@apollo/client';
import { signIn, useSession } from 'next-auth/react';
import { ArrowLeft, Home, Lock, PackageCheck, ShieldCheck, UserPlus } from 'lucide-react';
import {
  COUNTRY_NAMES,
  DIGITISE_DRAFT_KEY,
  EMPTY_ADDRESS,
  draftToInput,
  formatMoney,
  policySlug,
  type AddressForm,
  fullName,
  type DigitiseDraft,
} from '@/lib/digitisation';
import { MY_POSTAL_ADDRESS, SAVE_POSTAL_ADDRESS, countryName, formatAddress, type SavedAddress } from '@/components/profile/PostalAddressCard';

// Checkout of the digitisation service: account, the customer's address,
// how each leg travels - our quoted prepaid label, or the customer's own
// carrier (to us) and own prepaid label (back) - insurance, acceptance of
// the terms, then payment with Stripe. There is no pickup: after payment the
// customer prints our label and drops the parcel off, or sends it their way.
// The selection comes from the configurator (localStorage), so it survives
// creating an account on the way.

const GET_CHECKOUT = gql`
  query DigitisationCheckout($input: DigitisationCheckoutInput!) {
    digitisationCheckout(input: $input) {
      available problems currency itemCount serviceCents totalCents shippingEstimated adminTrial customsDeclaration labelInboundAvailable labelReturnAvailable
      inboundShipping returnShipping ownCrossBorder
      seller { mode }
      importCharges { leg amountCents payer charged customsCase procedure dutyCents taxCents brokerageCents }
      lines { sku label quantity totalCents }
      extraLines { sku label quantity totalCents }
      lab { code name country }
      policies { id kind version title required }
    }
  }
`;

const GET_SHIPPING = gql`
  query DigitisationShippingOptions($input: DigitisationShippingInput!) {
    digitisationShippingOptions(input: $input) {
      mode problems
      inbound { id label deliveryDays amountCents currency dropOffCarrier dropOffUrl }
      returnOptions { id label deliveryDays amountCents currency }
    }
  }
`;

const CREATE_ORDER = gql`
  mutation CreateDigitisationOrder($input: CreateDigitisationOrderInput!) {
    createDigitisationOrder(input: $input) { number checkoutUrl }
  }
`;

function AddressFields({ value, onChange, country, idPrefix }: { value: AddressForm; onChange(next: AddressForm): void; country: string; idPrefix: string }) {
  const input = (key: keyof AddressForm, label: string, props: Record<string, any> = {}) => (
    <label className="block text-sm">
      <span className="font-medium text-gray-700">{label}</span>
      <input
        id={`${idPrefix}-${key}`}
        value={value[key]}
        onChange={(event) => onChange({ ...value, [key]: event.target.value })}
        className="input mt-1 w-full"
        {...props}
      />
    </label>
  );
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {input('firstName', 'First name', { autoComplete: 'given-name', required: true })}
      {input('lastName', 'Last name', { autoComplete: 'family-name', required: true })}
      <div className="sm:col-span-2">{input('company', 'Company (optional)', { autoComplete: 'organization' })}</div>
      <div className="sm:col-span-2">{input('street1', 'Street and number', { autoComplete: 'address-line1', required: true })}</div>
      <div className="sm:col-span-2">{input('street2', 'Apartment, floor, c/o (optional)', { autoComplete: 'address-line2' })}</div>
      {input('postalCode', country === 'US' ? 'ZIP code' : 'Postal code', { autoComplete: 'postal-code', required: true })}
      {input('city', 'City', { autoComplete: 'address-level2', required: true })}
      {country === 'US' && input('region', 'State', { autoComplete: 'address-level1', required: true, placeholder: 'NY' })}
      <label className="block text-sm">
        <span className="font-medium text-gray-700">Country</span>
        <input value={COUNTRY_NAMES[country] ?? country} disabled className="input mt-1 w-full bg-gray-50" />
      </label>
      {input('phone', 'Phone (printed on the label)', { autoComplete: 'tel', inputMode: 'tel', required: true, placeholder: '+' })}
    </div>
  );
}

const toAddressInput = (form: AddressForm, country: string) => ({
  name: fullName(form),
  company: form.company || null,
  street1: form.street1,
  street2: form.street2 || null,
  postalCode: form.postalCode,
  city: form.city,
  region: form.region || null,
  country,
  phone: form.phone,
  email: form.email || null,
});

const addressComplete = (form: AddressForm, country: string) =>
  Boolean(form.firstName.trim() && form.lastName.trim() && form.street1.trim() && form.postalCode.trim() && form.city.trim() && form.phone.trim() && (country !== 'US' || form.region.trim()));

function CourierChoice({ title, options, value, onChange, name }: { title: string; options: any[]; value: string; onChange(id: string): void; name: string }) {
  return (
    <div>
      <p className="mb-2 text-sm font-medium text-gray-700">{title}</p>
      <div className="space-y-2">
        {options.map((option) => (
          <label key={option.id} className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg border p-3 text-sm ${value === option.id ? 'border-primary-500 bg-primary-50' : 'border-gray-200'}`}>
            <span className="flex items-center gap-2">
              <input type="radio" name={name} checked={value === option.id} onChange={() => onChange(option.id)} />
              <span>
                <span className="font-medium text-ink">{option.label}</span>
                {option.deliveryDays ? <span className="text-muted"> · about {option.deliveryDays} day{option.deliveryDays === 1 ? '' : 's'}</span> : null}
              </span>
            </span>
            <span className="tabular-nums font-medium">{formatMoney(option.amountCents, option.currency)}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

type Way = 'LABEL' | 'OWN';

// One leg: our prepaid label, or the customer's own carrier / label.
function ShippingWay({ title, name, value, onChange, choices }: { title: string; name: string; value: Way; onChange(next: Way): void; choices: Array<{ value: Way; label: string; hint: string; unavailable?: string | null }> }) {
  return (
    <div role="radiogroup" aria-label={title}>
      <p className="mb-2 text-sm font-medium text-gray-700">{title}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {choices.map((choice) => (
          <label key={choice.value} className={`flex items-start gap-2 rounded-lg border p-3 text-sm ${choice.unavailable ? 'cursor-not-allowed border-gray-200 bg-gray-50 opacity-70' : value === choice.value ? 'cursor-pointer border-primary-500 bg-primary-50' : 'cursor-pointer border-gray-200'}`}>
            <input type="radio" name={name} value={choice.value} checked={value === choice.value} disabled={Boolean(choice.unavailable)} onChange={() => onChange(choice.value)} className="mt-1" data-testid={`${name}-${choice.value.toLowerCase()}`} />
            <span>
              <span className="block font-medium text-ink">{choice.label}</span>
              <span className="block text-xs text-muted" data-testid={choice.unavailable ? `${name}-${choice.value.toLowerCase()}-unavailable` : undefined}>{choice.unavailable ?? choice.hint}</span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

export default function DigitiseCheckoutPage() {
  const router = useRouter();
  const { data: session, status } = useSession();
  const signedIn = status === 'authenticated';
  const [draft, setDraft] = useState<DigitiseDraft | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    try {
      setDraft(JSON.parse(localStorage.getItem(DIGITISE_DRAFT_KEY) ?? 'null'));
    } catch {
      setDraft(null);
    }
    setLoaded(true);
  }, []);

  const [pickup, setPickup] = useState<AddressForm>(EMPTY_ADDRESS);
  const [sameReturn, setSameReturn] = useState(true);
  const [returnAddress, setReturnAddress] = useState<AddressForm>(EMPTY_ADDRESS);
  const [declaredValue, setDeclaredValue] = useState('');
  const [insured, setInsured] = useState(false);
  const [inboundWay, setInboundWay] = useState<Way>('LABEL');
  const [returnWay, setReturnWay] = useState<Way>('LABEL');
  const [notes, setNotes] = useState('');
  const [accepted, setAccepted] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  const [createOrder, { loading: creating }] = useMutation(CREATE_ORDER);

  // The saved profile address (user decision 2026-12-20): confirmed as the
  // shipping address, or the customer enters another one; the order's
  // country follows it.
  const { data: savedData } = useQuery(MY_POSTAL_ADDRESS, { skip: status !== 'authenticated' });
  const [saveAddress] = useMutation(SAVE_POSTAL_ADDRESS, { refetchQueries: ['MyPostalAddress'] });
  const saved: SavedAddress | null = savedData?.myPostalAddress ?? null;
  const savedServed = Boolean(saved && Object.keys(COUNTRY_NAMES).includes(saved.country));
  const savedMatches = Boolean(saved && draft && saved.country === draft.country);
  const [addressChoice, setAddressChoice] = useState<'saved' | 'other'>('saved');
  const useSaved = savedMatches && addressChoice === 'saved';
  const [rememberAddress, setRememberAddress] = useState(true);
  useEffect(() => {
    if (!saved || !savedMatches) return;
    if (addressChoice === 'saved') {
      setPickup((current) => ({
        ...current,
        firstName: saved.firstName, lastName: saved.lastName, company: saved.company ?? '', street1: saved.street1, street2: saved.street2 ?? '',
        postalCode: saved.postalCode, city: saved.city, region: saved.region ?? '', phone: saved.phone ?? current.phone,
      }));
    } else {
      setPickup({ ...EMPTY_ADDRESS, firstName: session?.givenName ?? '', lastName: session?.familyName ?? '' });
    }
  }, [JSON.stringify(saved), savedMatches, addressChoice]); // eslint-disable-line react-hooks/exhaustive-deps
  // The order is for the saved address's country: switch the draft to it.
  function shipFromSavedCountry() {
    if (!draft || !saved) return;
    const next = { ...draft, country: saved.country };
    localStorage.setItem(DIGITISE_DRAFT_KEY, JSON.stringify(next));
    setDraft(next as DigitiseDraft);
    setAddressChoice('saved');
  }

  useEffect(() => {
    // Prefilled from the first and last name registered in Keycloak (never
    // guessed by splitting the display name).
    const firstName = session?.givenName ?? '';
    const lastName = session?.familyName ?? '';
    if (firstName || lastName) setPickup((current) => (current.firstName || current.lastName ? current : { ...current, firstName, lastName }));
  }, [session?.givenName, session?.familyName]);

  const base = draft ? draftToInput(draft) : null;
  const declaredValueCents = Math.round((Number(declaredValue.replace(',', '.')) || 0) * 100);

  // The quoted transport once the address is complete (debounced, so
  // typing does not ask the carrier on every key).
  const country = draft?.country ?? 'US';
  const wantReturn = draft?.originals === 'RETURN';
  const ownIn = inboundWay === 'OWN';
  const ownBack = wantReturn && returnWay === 'OWN';
  // Insurance covers only the legs on our labels.
  const insurable = !ownIn || (wantReturn && !ownBack);
  const insuredNow = insured && insurable;
  const ways = { inboundShipping: inboundWay, returnShipping: wantReturn ? returnWay : null };
  // Parcels to the Swiss lab from abroad carry a customs declaration: the
  // value is needed even without insurance. The server knows the route's lab
  // (every pilot market ships to Switzerland; assume so until it answers).
  const [customs, setCustoms] = useState<{ country: string; value: boolean } | null>(null);
  const crossBorder = customs?.country === country ? customs.value : country !== 'CH';
  const declared = insuredNow || crossBorder ? declaredValueCents : 0;
  const shippingInput = useMemo(() => {
    if (!signedIn || !base?.lines.length || !addressComplete(pickup, country)) return null;
    if (wantReturn && !sameReturn && !addressComplete(returnAddress, country)) return null;
    // Nothing to quote when no leg travels on our label.
    if (ownIn && (!wantReturn || ownBack)) return null;
    return {
      ...base,
      ...ways,
      declaredValueCents: declared,
      insured: insuredNow && declaredValueCents > 0,
      pickupAddress: toAddressInput({ ...pickup, email: '' }, country),
      returnAddress: wantReturn && !sameReturn ? toAddressInput(returnAddress, country) : null,
    };
  }, [signedIn, JSON.stringify(base), JSON.stringify(pickup), JSON.stringify(returnAddress), sameReturn, insuredNow, declared, country, wantReturn, ownIn, ownBack]); // eslint-disable-line react-hooks/exhaustive-deps
  const [shippingDebounced, setShippingDebounced] = useState<any>(null);
  useEffect(() => {
    const timer = setTimeout(() => setShippingDebounced(shippingInput), 900);
    return () => clearTimeout(timer);
  }, [JSON.stringify(shippingInput)]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data: shippingData, loading: shippingLoading } = useQuery(GET_SHIPPING, { variables: { input: shippingDebounced }, skip: !shippingDebounced, fetchPolicy: 'network-only' });
  const shipping = shippingDebounced ? shippingData?.digitisationShippingOptions : null;
  const [inboundRateId, setInboundRateId] = useState('');
  const [returnRateId, setReturnRateId] = useState('');
  // Keep the choice if it is still offered, else take the cheapest.
  useEffect(() => {
    const inbound = shipping?.inbound ?? [];
    const back = shipping?.returnOptions ?? [];
    setInboundRateId((current) => (inbound.some((o: any) => o.id === current) ? current : inbound[0]?.id ?? ''));
    setReturnRateId((current) => (back.some((o: any) => o.id === current) ? current : back[0]?.id ?? ''));
  }, [shipping]);
  const ratesChosen = (ownIn || Boolean(inboundRateId)) && (!wantReturn || ownBack || Boolean(returnRateId));
  const addressReady = signedIn && addressComplete(pickup, country) && (!wantReturn || sameReturn || addressComplete(returnAddress, country));
  const pendingRates = Boolean(shippingInput) && (JSON.stringify(shippingInput) !== JSON.stringify(shippingDebounced) || shippingLoading);

  const checkoutInput = useMemo(
    () =>
      base && base.lines.length
        ? {
            ...base,
            ...ways,
            declaredValueCents: declared,
            insured: insuredNow && declaredValueCents > 0,
            inboundRateId: shipping && !ownIn && inboundRateId ? inboundRateId : null,
            returnRateId: shipping && wantReturn && !ownBack && returnRateId ? returnRateId : null,
          }
        : null,
    [JSON.stringify(base), insuredNow, declared, inboundRateId, returnRateId, Boolean(shipping), wantReturn, ownIn, ownBack], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const { data, previousData, loading, error: checkoutError } = useQuery(GET_CHECKOUT, { variables: { input: checkoutInput }, skip: !checkoutInput });
  const checkout = (data ?? previousData)?.digitisationCheckout;
  // Where our prepaid label is not open yet, the checkout starts on the
  // customer's own carrier (or own label) instead of showing an error.
  const labelIn = checkout?.labelInboundAvailable ?? null;
  const labelBack = checkout?.labelReturnAvailable ?? null;
  useEffect(() => {
    if (labelIn === false && inboundWay === 'LABEL') setInboundWay('OWN');
    if (labelBack === false && returnWay === 'LABEL') setReturnWay('OWN');
  }, [labelIn, labelBack]); // eslint-disable-line react-hooks/exhaustive-deps
  const switchingWays = (labelIn === false && inboundWay === 'LABEL') || (wantReturn && labelBack === false && returnWay === 'LABEL');
  const labelNote = (way: 'in' | 'back') => `Not available ${way === 'in' ? 'in' : 'for'} ${COUNTRY_NAMES[draft?.country ?? ''] ?? 'your country'} yet.`;
  const customsAnswer = data?.digitisationCheckout?.customsDeclaration;
  useEffect(() => {
    if (typeof customsAnswer === 'boolean') setCustoms({ country, value: customsAnswer });
  }, [customsAnswer, country]);

  if (!loaded) return null;
  if (!draft || !base?.lines.length) {
    return (
      <main className="mx-auto box-content max-w-3xl px-6 py-20 text-center">
        <h1 className="text-2xl font-bold text-ink">Nothing to check out yet</h1>
        <p className="mt-3 text-muted">Choose your cassettes, CDs or records first.</p>
        <Link href="/library?tab=digitise" className="btn-primary mt-6">Choose what to digitise</Link>
      </main>
    );
  }

  const currency = checkout?.currency ?? 'USD';
  const requiredPolicies = (checkout?.policies ?? []).filter((doc: any) => doc.required);
  const allAccepted = requiredPolicies.every((doc: any) => accepted[doc.id]);
  const callbackUrl = '/library/digitise/checkout';

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    if (!allAccepted) {
      setError('Please accept the terms to continue.');
      return;
    }
    try {
      // A new or different address is saved to the profile when asked.
      if (!useSaved && rememberAddress) {
        const { email, ...fields } = pickup as any;
        await saveAddress({
          variables: { input: { ...fields, company: fields.company || null, street2: fields.street2 || null, region: fields.region || null, phone: fields.phone || null, country: draft!.country } },
        }).catch(() => undefined);
      }
      const { data: result } = await createOrder({
        variables: {
          input: {
            ...base,
            ...ways,
            declaredValueCents: declared,
            insured: insuredNow && declaredValueCents > 0,
            pickupAddress: toAddressInput({ ...pickup, email: pickup.email || session?.user?.email || '' }, draft!.country),
            returnAddress: draft!.originals === 'RETURN' && !sameReturn ? toAddressInput(returnAddress, draft!.country) : null,
            inboundRateId: ownIn ? null : inboundRateId,
            returnRateId: wantReturn && !ownBack ? returnRateId : null,
            acceptedPolicyIds: (checkout?.policies ?? []).filter((doc: any) => accepted[doc.id]).map((doc: any) => doc.id),
            customerNotes: notes || null,
          },
        },
      });
      localStorage.removeItem(DIGITISE_DRAFT_KEY);
      const { number, checkoutUrl } = result.createDigitisationOrder;
      if (checkoutUrl) window.location.assign(checkoutUrl);
      else router.push(`/library/digitise/orders/${number}?payment=unavailable`);
    } catch (e: any) {
      setError(e?.graphQLErrors?.[0]?.message ?? e?.message ?? 'The order could not be placed.');
    }
  }

  return (
    <main className="min-h-screen bg-gray-50">
      <div className="mx-auto box-content max-w-6xl px-6 py-8">
        <Link href="/library?tab=digitise" className="mb-4 flex w-fit items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
          <ArrowLeft className="h-4 w-4" /> Change your selection
        </Link>
        <h1 className="mb-6 text-3xl font-bold text-ink">Checkout</h1>

        <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-8">
          <div className="space-y-6">
            {status === 'loading' ? (
              <div className="card p-5 text-sm text-gray-500">Loading…</div>
            ) : !signedIn ? (
              <div className="card space-y-4 p-6" data-testid="checkout-account">
                <h2 className="flex items-center gap-2 text-lg font-semibold text-ink"><UserPlus className="h-5 w-5 text-primary-600" /> Your account</h2>
                <p className="text-sm text-muted">
                  Your recordings will be kept privately in your Library account, so we need one to continue. Your selection is saved and waits for you here.
                </p>
                <div className="flex flex-wrap gap-3">
                  <button type="button" onClick={() => signIn('keycloak', { callbackUrl }, { prompt: 'create' })} className="btn-primary">Create an account</button>
                  <button type="button" onClick={() => signIn('keycloak', { callbackUrl })} className="btn-secondary">I have an account - sign in</button>
                </div>
              </div>
            ) : (
              <form id="checkout-form" onSubmit={onSubmit} className="space-y-6">
                <fieldset className="card space-y-4 p-5">
                  <legend className="sr-only">Your address</legend>
                  <h2 className="flex items-center gap-2 text-lg font-semibold text-ink"><Home className="h-5 w-5 text-primary-600" /> Your address</h2>
                  {saved && !savedMatches && savedServed && (
                    <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="saved-address-country">
                      Your saved address is in {countryName(saved.country)}, but this order is for {countryName(draft.country)}.{' '}
                      <button type="button" onClick={shipFromSavedCountry} className="font-medium underline">Send from my address in {countryName(saved.country)}</button>
                      {' '}- or enter an address in {countryName(draft.country)} below.
                    </p>
                  )}
                  {savedMatches && (
                    <div className="space-y-2" role="radiogroup" aria-label="Which address" data-testid="saved-address-choice">
                      <label className={`flex cursor-pointer gap-3 rounded-lg border p-3 text-sm ${addressChoice === 'saved' ? 'border-primary-500 bg-primary-50/40' : 'border-gray-200'}`}>
                        <input type="radio" name="address-choice" checked={addressChoice === 'saved'} onChange={() => setAddressChoice('saved')} className="mt-1" data-testid="address-saved" />
                        <span>
                          <span className="font-medium text-ink">Send from my saved address</span>
                          <address className="mt-1 not-italic text-gray-600">{formatAddress(saved!).join(', ')}</address>
                        </span>
                      </label>
                      <label className={`flex cursor-pointer gap-3 rounded-lg border p-3 text-sm ${addressChoice === 'other' ? 'border-primary-500 bg-primary-50/40' : 'border-gray-200'}`}>
                        <input type="radio" name="address-choice" checked={addressChoice === 'other'} onChange={() => setAddressChoice('other')} className="mt-1" data-testid="address-other" />
                        <span className="font-medium text-ink">Use a different address</span>
                      </label>
                    </div>
                  )}
                  {useSaved ? (
                    !saved!.phone && (
                      <label className="block text-sm">
                        <span className="font-medium text-gray-700">Phone (printed on the label)</span>
                        <input id="sender-phone" value={pickup.phone} onChange={(event) => setPickup({ ...pickup, phone: event.target.value })} autoComplete="tel" inputMode="tel" required placeholder="+" className="input mt-1 w-full" />
                      </label>
                    )
                  ) : (
                    <>
                      <AddressFields value={pickup} onChange={setPickup} country={draft.country} idPrefix="sender" />
                      <label className="flex items-center gap-2 text-sm text-gray-700">
                        <input type="checkbox" checked={rememberAddress} onChange={(event) => setRememberAddress(event.target.checked)} data-testid="remember-address" />
                        {saved ? 'Save this address to my profile instead of the one saved' : 'Save this address to my profile for next time'}
                      </label>
                    </>
                  )}
                  {crossBorder && (
                    <label className="block text-sm">
                      <span className="font-medium text-gray-700">Value of your recordings ({currency}), for the customs declaration</span>
                      <input value={declaredValue} onChange={(event) => setDeclaredValue(event.target.value)} inputMode="decimal" className="input mt-1 w-40" placeholder="200" required />
                    </label>
                  )}
                  {draft.originals === 'RETURN' && (
                    <div className="space-y-3 border-t border-gray-100 pt-4">
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" checked={sameReturn} onChange={(event) => setSameReturn(event.target.checked)} />
                        Send my originals back to the same address
                      </label>
                      {!sameReturn && <AddressFields value={returnAddress} onChange={setReturnAddress} country={draft.country} idPrefix="return" />}
                    </div>
                  )}
                </fieldset>

                <fieldset className="card space-y-4 p-5" data-testid="checkout-courier">
                  <legend className="sr-only">Shipping</legend>
                  <h2 className="flex items-center gap-2 text-lg font-semibold text-ink"><PackageCheck className="h-5 w-5 text-primary-600" /> Shipping</h2>
                  <ShippingWay
                    title="How does your parcel get to our studio?"
                    name="inbound-way"
                    value={inboundWay}
                    onChange={setInboundWay}
                    choices={[
                      { value: 'LABEL', label: 'Our prepaid label', hint: 'After payment you print the label and hand the parcel in at a drop-off point near you.', unavailable: labelIn === false ? labelNote('in') : null },
                      { value: 'OWN', label: 'My own carrier', hint: 'You send the parcel yourself, with any carrier you like, and pay them directly. We send you our address.' },
                    ]}
                  />
                  {wantReturn && (
                    <ShippingWay
                      title="How do your originals come back?"
                      name="return-way"
                      value={returnWay}
                      onChange={setReturnWay}
                      choices={[
                        { value: 'LABEL', label: 'Our prepaid return label', hint: 'We buy the return label and send the box back to you.', unavailable: labelBack === false ? labelNote('back') : null },
                        { value: 'OWN', label: 'My own prepaid label', hint: 'You upload a prepaid label of your carrier on your order page; we pack the box and hand it over.' },
                      ]}
                    />
                  )}
                  {(ownIn || ownBack) && (
                    <div className="rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-700" data-testid="own-shipping-note">
                      {ownIn && <p>Your parcel travels at your risk until it arrives in our studio - insure it with your carrier if you like. Adding the carrier and tracking number on your order page is optional.</p>}
                      {ownBack && <p className={ownIn ? 'mt-1' : ''}>We hold your originals until your return label arrives; the terms say for how long.</p>}
                      {checkout?.ownCrossBorder && (
                        <p className="mt-1 font-medium">Across a border, you are the shipper: declare the parcel with your carrier and pay all duties and taxes, so nothing is due on arrival (DDP). We cannot accept a parcel with charges to pay.</p>
                      )}
                    </div>
                  )}
                  {ownIn && (!wantReturn || ownBack) ? null : !shippingInput ? (
                    <p className="text-sm text-muted">Enter your address above{crossBorder ? ' and the value of your recordings' : ''} to see the shipping price.</p>
                  ) : pendingRates && !shipping ? (
                    <p className="text-sm text-muted">Asking the carrier for the price…</p>
                  ) : shipping ? (
                    <div className={`space-y-4 ${pendingRates ? 'opacity-60' : ''}`}>
                      {!switchingWays && shipping.problems.map((problem: string) => <p key={problem} className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{problem}</p>)}
                      {shipping.inbound.length > 0 && (
                        <>
                          <CourierChoice title="Prepaid label to our studio" name="inbound-rate" options={shipping.inbound} value={inboundRateId} onChange={setInboundRateId} />
                          {shipping.inbound[0]?.dropOffUrl && (
                            <p className="text-xs text-muted">
                              You hand the parcel in at a {shipping.inbound[0].dropOffCarrier ?? 'carrier'} drop-off point.{' '}
                              <a href={shipping.inbound[0].dropOffUrl} target="_blank" rel="noopener noreferrer" className="text-primary-700 underline">Find one near you</a>
                            </p>
                          )}
                        </>
                      )}
                      {wantReturn && shipping.returnOptions.length > 0 && (
                        <CourierChoice title="Return postage for your originals" name="return-rate" options={shipping.returnOptions} value={returnRateId} onChange={setReturnRateId} />
                      )}
                      <p className="text-xs text-muted">The carrier's price for your parcel, quoted for 2 hours.{shipping.mode === 'TEST' ? ' Test mode: no real label is bought.' : ''}</p>
                    </div>
                  ) : null}
                </fieldset>

                <fieldset className="card space-y-3 p-5">
                  <legend className="sr-only">Insurance</legend>
                  <h2 className="flex items-center gap-2 text-lg font-semibold text-ink"><ShieldCheck className="h-5 w-5 text-primary-600" /> Shipping insurance</h2>
                  {!insurable ? (
                    <p className="text-sm text-muted">Our insurance covers only parcels on our labels. With your own carrier, insure the parcel with them.</p>
                  ) : (
                    <label className="flex items-start gap-2 text-sm">
                      <input type="checkbox" checked={insured} onChange={(event) => setInsured(event.target.checked)} className="mt-1" />
                      <span>
                        Insure the parcel{!wantReturn ? '' : ownIn ? ' on the way back' : ownBack ? ' on the way to our studio' : ' both ways'} for its replacement value. Sentimental value cannot be insured.
                      </span>
                    </label>
                  )}
                  {insuredNow && (
                    <label className="block text-sm">
                      <span className="font-medium text-gray-700">Value of the contents ({currency})</span>
                      <input value={declaredValue} onChange={(event) => setDeclaredValue(event.target.value)} inputMode="decimal" className="input mt-1 w-40" placeholder="500" />
                    </label>
                  )}
                </fieldset>

                <div className="card space-y-3 p-5">
                  <label className="block text-sm">
                    <span className="font-medium text-gray-700">Anything we should know? (optional)</span>
                    <textarea value={notes} onChange={(event) => setNotes(event.target.value)} rows={3} maxLength={2000} className="input mt-1 w-full" placeholder="e.g. a tape is damaged, track names, which side first…" />
                  </label>
                </div>

                <div className="card space-y-3 p-5">
                  {requiredPolicies.length === 0 && <p className="text-sm text-amber-800">Our terms are being finalised - ordering opens once they are published.</p>}
                  {requiredPolicies.map((doc: any) => (
                    <label key={doc.id} className="flex items-start gap-2 text-sm">
                      <input type="checkbox" checked={Boolean(accepted[doc.id])} onChange={(event) => setAccepted({ ...accepted, [doc.id]: event.target.checked })} className="mt-1" />
                      <span>
                        I have read and accept the{' '}
                        <Link href={`/library/digitise/policies/${policySlug(doc.kind)}`} target="_blank" className="text-primary-700 underline">{doc.title}</Link>{' '}
                        (version {doc.version}).
                      </span>
                    </label>
                  ))}
                </div>
              </form>
            )}
          </div>

          <aside className="mt-6 lg:mt-0">
            <div className="card space-y-4 p-5 lg:sticky lg:top-20" data-testid="checkout-summary">
              <h2 className="text-lg font-semibold text-ink">Your order</h2>
              {checkoutError && <p className="text-sm text-red-700">{checkoutError.message}</p>}
              {checkout && (
                <>
                  <ul className="space-y-1.5 text-sm">
                    {[...checkout.lines, ...checkout.extraLines].map((line: any) => (
                      <li key={line.sku} className={`flex justify-between gap-3 ${line.totalCents < 0 ? 'text-emerald-700' : ''}`}>
                        <span className={line.totalCents < 0 ? '' : 'text-gray-700'}>{line.quantity > 1 ? `${line.quantity} × ` : ''}{line.label}</span>
                        <span className="tabular-nums">{line.totalCents < 0 ? '−' : ''}{formatMoney(Math.abs(line.totalCents), currency)}</span>
                      </li>
                    ))}
                  </ul>
                  <div className={`flex items-baseline justify-between border-t border-gray-100 pt-3 ${loading ? 'opacity-60' : ''}`}>
                    <span className="font-semibold text-ink">Total</span>
                    <span className="text-xl font-bold tabular-nums text-ink" data-testid="checkout-total">{formatMoney(checkout.totalCents, currency)}</span>
                  </div>
                  {checkout.shippingEstimated && <p className="text-xs text-muted">Shipping is an estimate until you enter your address.</p>}
                  {checkout.importCharges
                    .filter((charge: any) => !charge.charged && charge.payer === 'CUSTOMER_ON_DELIVERY')
                    .map((charge: any) => (
                      <p key={charge.leg} className="text-xs text-muted">
                        Not included: estimated duty and import tax of about {formatMoney(charge.dutyCents + charge.taxCents, currency)} and customs clearance of about {formatMoney(charge.brokerageCents, currency)} {charge.leg === 'RETURN' ? 'when your originals come back' : 'on arrival'}, paid to the carrier on delivery. The actual amounts are set by customs.
                      </p>
                    ))}
                  {checkout.seller?.mode === 'TEST' && <p className="rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-900">Test order: paid with a Stripe test payment - nothing is charged. Live orders open per country only after explicit activation.</p>}
                  {checkout.adminTrial && <p className="rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-900">Admin test: this shipping route is not live yet (EasyPost test key).</p>}
                  {!switchingWays && checkout.problems.map((problem: string) => <p key={problem} className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{problem}</p>)}
                </>
              )}
              {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
              <button
                type="submit"
                form="checkout-form"
                disabled={!signedIn || !checkout?.available || creating || !allAccepted || requiredPolicies.length === 0 || !ratesChosen || pendingRates || checkout?.shippingEstimated || !addressReady}
                className="btn-primary flex w-full items-center justify-center gap-2"
                data-testid="checkout-pay"
              >
                <Lock className="h-4 w-4" /> {creating ? 'Opening payment…' : checkout ? `Pay ${formatMoney(checkout.totalCents, currency)}` : 'Pay'}
              </button>
              <p className="text-center text-xs text-muted">Secure card payment with Stripe. {ownIn ? 'You can cancel for a full refund until you send your parcel.' : 'You can cancel for a full refund until your shipping label is issued.'}</p>
            </div>
          </aside>
        </div>
      </div>
    </main>
  );
}
