import { DIGITISATION_COUNTRIES } from './digitisationPricing.js';

// Digitisation labs (DigitisationLab rows): validation of the admin's edits
// and routing of an order to a lab. Pure, unit-tested.

export class LabInputError extends Error {}

export type ParcelPreset = { name: string; maxItems: number; lengthCm: number; widthCm: number; heightCm: number; weightKg: number };

export type LabInput = {
  enabled?: boolean;
  name?: string;
  legalName?: string | null;
  street1?: string | null;
  street2?: string | null;
  postalCode?: string | null;
  city?: string | null;
  region?: string | null;
  phone?: string | null;
  email?: string | null;
  routingCountries?: string[];
  pickupDays?: number[];
  pickupLeadDays?: number;
  receivingHours?: string | null;
  inboundServices?: string[];
  returnServices?: string[];
  parcelPresets?: ParcelPreset[];
  notes?: string | null;
};

const SERVED = new Set<string>(DIGITISATION_COUNTRIES.map((country) => country.code));

function text(value: unknown, label: string, max: number): string | null {
  if (value == null) return null;
  const cleaned = String(value).replace(/\s+/g, ' ').trim();
  if (cleaned.length > max) throw new LabInputError(`${label} is too long (at most ${max} characters).`);
  return cleaned || null;
}

function list(values: unknown, label: string, max: number): string[] {
  if (!Array.isArray(values)) return [];
  const cleaned = [...new Set(values.map((value) => text(value, label, 80)).filter((value): value is string => Boolean(value)))];
  if (cleaned.length > max) throw new LabInputError(`${label}: at most ${max} entries.`);
  return cleaned;
}

function presets(values: unknown): ParcelPreset[] {
  if (!Array.isArray(values)) return [];
  if (values.length > 10) throw new LabInputError('At most 10 parcel presets.');
  const result = values.map((value: any, index) => {
    const name = text(value?.name, 'Parcel name', 60) ?? `Box ${index + 1}`;
    const number = (field: string, min: number, max: number) => {
      const n = Number(value?.[field]);
      if (!Number.isFinite(n) || n < min || n > max) throw new LabInputError(`${name}: ${field} must be between ${min} and ${max}.`);
      return Math.round(n * 10) / 10;
    };
    return {
      name,
      maxItems: Math.trunc(number('maxItems', 1, 1000)),
      lengthCm: number('lengthCm', 1, 300),
      widthCm: number('widthCm', 1, 300),
      heightCm: number('heightCm', 1, 300),
      weightKg: number('weightKg', 0.1, 70),
    };
  });
  return result.sort((a, b) => a.maxItems - b.maxItems);
}

// Cleans an admin's edit of a lab. An enabled lab needs everything a
// courier needs: full address, phone, e-mail, at least one pickup day,
// country and parcel preset.
export function validateLabInput(labCountry: string, input: LabInput) {
  const data = {
    enabled: input.enabled === true,
    name: text(input.name, 'Name', 120) ?? '',
    legalName: text(input.legalName, 'Legal name', 160),
    street1: text(input.street1, 'Street', 120),
    street2: text(input.street2, 'Street (line 2)', 120),
    postalCode: text(input.postalCode, 'Postal code', 20),
    city: text(input.city, 'City', 80),
    region: text(input.region, 'Region', 80),
    phone: text(input.phone, 'Phone', 40),
    email: text(input.email, 'E-mail', 160),
    routingCountries: list(input.routingCountries, 'Countries', 10).map((code) => code.toUpperCase()),
    pickupDays: [...new Set((input.pickupDays ?? []).map((day) => Math.trunc(Number(day))))].filter((day) => day >= 1 && day <= 7).sort(),
    pickupLeadDays: Math.trunc(Number(input.pickupLeadDays ?? 2)),
    receivingHours: text(input.receivingHours, 'Receiving hours', 200),
    inboundServices: list(input.inboundServices, 'Pickup services', 10),
    returnServices: list(input.returnServices, 'Return services', 10),
    parcelPresets: presets(input.parcelPresets),
    notes: input.notes == null ? null : String(input.notes).trim().slice(0, 2000) || null,
  };
  if (!data.name) throw new LabInputError('The lab needs a name.');
  // EasyPost names: a carrier ("DHLExpress") or carrier:service ("USPS:Priority").
  const badService = [...data.inboundServices, ...data.returnServices].find((entry) => !/^[A-Za-z0-9]+(:[A-Za-z0-9_]+)?$/.test(entry));
  if (badService) throw new LabInputError(`"${badService}" is not an EasyPost name - use a carrier like DHLExpress or USPS, or carrier:service like USPS:Priority.`);
  const unknown = data.routingCountries.filter((code) => !SERVED.has(code));
  if (unknown.length) throw new LabInputError(`We do not collect from ${unknown.join(', ')}.`);
  if (!Number.isFinite(data.pickupLeadDays) || data.pickupLeadDays < 0 || data.pickupLeadDays > 30) {
    throw new LabInputError('The earliest pickup must be 0 to 30 working days after payment.');
  }
  if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) throw new LabInputError('The e-mail address is not valid.');
  if (data.phone && !/^\+?[0-9 ()./-]{6,}$/.test(data.phone)) throw new LabInputError('The phone number is not valid (use +41 ...).');
  if (data.enabled) {
    const missing: string[] = (
      [
        ['street', data.street1],
        ['postal code', data.postalCode],
        ['city', data.city],
        ['phone', data.phone],
        ['e-mail', data.email],
      ] as const
    )
      .filter(([, value]) => !value)
      .map(([label]) => label);
    if (labCountry === 'US' && !data.region) missing.push('state');
    if (missing.length) throw new LabInputError(`An open lab needs its ${missing.join(', ')} for the couriers.`);
    if (data.routingCountries.length === 0) throw new LabInputError('An open lab must serve at least one country.');
    if (data.pickupDays.length === 0) throw new LabInputError('An open lab needs at least one pickup day.');
    if (data.parcelPresets.length === 0) throw new LabInputError('An open lab needs at least one parcel preset.');
  }
  return data;
}

type RoutableLab = { code: string; enabled: boolean; country: string; routingCountries: string[] };

// The lab an order from `country` goes to: an open lab serving that
// country, preferring one in the same country (no customs). Null if none.
export function routeToLab<T extends RoutableLab>(labs: T[], country: string): T | null {
  const candidates = labs.filter((lab) => lab.enabled && lab.routingCountries.includes(country));
  return candidates.find((lab) => lab.country === country) ?? candidates.sort((a, b) => a.code.localeCompare(b.code))[0] ?? null;
}

// Labs whose open state or address is incomplete, for the admin overview.
export function labIsComplete(lab: { street1?: string | null; postalCode?: string | null; city?: string | null; phone?: string | null; email?: string | null }): boolean {
  return Boolean(lab.street1 && lab.postalCode && lab.city && lab.phone && lab.email);
}
