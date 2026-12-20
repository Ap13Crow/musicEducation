// Shared by the digitisation configurator (/library/digitise) and, later,
// checkout and the order pages.

// The visitor's selection, kept on this device so it survives signing in.
export const DIGITISE_DRAFT_KEY = 'mmc-digitise-draft';

export type DigitiseCounts = { quantity: number; restoration: number; remaster: number; long: number };
export type DigitiseOriginals = 'RETURN' | 'DONATE' | 'DISPOSE';
export type DigitiseDraft = {
  country: string;
  media: Record<string, DigitiseCounts>;
  usbStick: boolean;
  cdCopies: number;
  originals: DigitiseOriginals;
};

const LOCALES: Record<string, string> = { USD: 'en-US', GBP: 'en-GB', CHF: 'de-CH', EUR: 'de-DE' };

export function formatMoney(cents: number, currency: string): string {
  return new Intl.NumberFormat(LOCALES[currency] ?? 'en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);
}

// Policy documents in URLs: DIGITISATION_TERMS <-> digitisation-terms.
export const policySlug = (kind: string) => kind.toLowerCase().replace(/_/g, '-');
export const policyKindFromSlug = (slug: string | undefined) =>
  slug && /^[a-z-]{3,60}$/.test(slug) ? slug.toUpperCase().replace(/-/g, '_') : null;

export const COUNTRY_NAMES: Record<string, string> = { US: 'United States', FR: 'France', DE: 'Germany', GB: 'United Kingdom', CH: 'Switzerland' };

export function formatPickupDate(ymd: string, options: Intl.DateTimeFormatOptions = { weekday: 'long', day: 'numeric', month: 'long' }): string {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString(undefined, { ...options, timeZone: 'UTC' });
}

// The draft as GraphQL quote/checkout input.
export function draftToInput(draft: DigitiseDraft) {
  return {
    country: draft.country,
    lines: Object.entries(draft.media)
      .filter(([, counts]) => counts.quantity > 0)
      .map(([sku, counts]) => ({ sku, quantity: counts.quantity, restoration: counts.restoration, remaster: counts.remaster, long: counts.long })),
    // Physical copies only within Switzerland (cross-border delivery is digital).
    usbStick: draft.country === 'CH' && draft.usbStick,
    cdCopies: draft.country === 'CH' ? draft.cdCopies : 0,
    originals: draft.originals,
  };
}

export type AddressForm = {
  // Two fields, not one "Full name": people otherwise guess the order.
  // Joined as "First Last" for the carrier label (fullName).
  firstName: string; lastName: string; company: string; street1: string; street2: string; postalCode: string; city: string; region: string; phone: string; email: string;
};
export const fullName = (form: Pick<AddressForm, 'firstName' | 'lastName'>) => `${form.firstName.trim()} ${form.lastName.trim()}`.trim();

export const EMPTY_ADDRESS: AddressForm = { firstName: '', lastName: '', company: '', street1: '', street2: '', postalCode: '', city: '', region: '', phone: '', email: '' };
