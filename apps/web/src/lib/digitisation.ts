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
