// The account's own postal address (user decision 2026-12-20), saved in the
// profile and used to fill in orders. First and last name are separate
// fields. Any country may be saved; orders still check their own rules
// (lib/digitisationOrders.ts validateAddress).
export class PostalAddressError extends Error {}

export type SavedPostalAddress = {
  firstName: string;
  lastName: string;
  company: string | null;
  street1: string;
  street2: string | null;
  postalCode: string;
  city: string;
  region: string | null;
  country: string;
  phone: string | null;
};

const POSTAL_PATTERNS: Record<string, RegExp> = {
  US: /^\d{5}(-\d{4})?$/,
  FR: /^\d{5}$/,
  DE: /^\d{5}$/,
  AT: /^\d{4}$/,
  CH: /^\d{4}$/,
  IT: /^\d{5}$/,
  ES: /^\d{5}$/,
  NL: /^\d{4} ?[A-Z]{2}$/i,
  GB: /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/i,
};

function field(value: unknown, label: string, max: number, required: boolean): string | null {
  const cleaned = value == null ? '' : String(value).replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    if (required) throw new PostalAddressError(`${label} is missing.`);
    return null;
  }
  if (cleaned.length > max) throw new PostalAddressError(`${label} is too long (at most ${max} characters).`);
  if (/[<>]/.test(cleaned)) throw new PostalAddressError(`${label} contains characters that are not allowed.`);
  return cleaned;
}

function personName(value: unknown, label: string): string {
  const cleaned = field(value, label, 100, true)!;
  if (/[@\d]/.test(cleaned)) throw new PostalAddressError(`${label} looks wrong - letters only, please.`);
  return cleaned;
}

export function validateSavedAddress(input: any): SavedPostalAddress {
  const country = String(input?.country ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new PostalAddressError('Choose a country.');
  const address: SavedPostalAddress = {
    firstName: personName(input?.firstName, 'First name'),
    lastName: personName(input?.lastName, 'Last name'),
    company: field(input?.company, 'Company', 100, false),
    street1: field(input?.street1, 'Street and number', 100, true)!,
    street2: field(input?.street2, 'Address line 2', 100, false),
    postalCode: field(input?.postalCode, 'Postal code', 12, true)!.toUpperCase(),
    city: field(input?.city, 'City', 80, true)!,
    region: field(input?.region, 'State or region', 60, country === 'US'),
    country,
    phone: field(input?.phone, 'Phone', 30, false),
  };
  const pattern = POSTAL_PATTERNS[country];
  if (pattern && !pattern.test(address.postalCode)) throw new PostalAddressError(`The postal code does not look right for ${country}.`);
  if (address.phone && (!/^\+?[0-9 ()./-]{6,}$/.test(address.phone) || address.phone.replace(/\D/g, '').length < 6)) {
    throw new PostalAddressError('The phone number is not valid.');
  }
  return address;
}
