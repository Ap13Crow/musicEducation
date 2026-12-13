// Customer-facing documents of the digitisation service, versioned in
// PolicyDocument. Pure helpers, unit-tested.

export const POLICY_KINDS = [
  { kind: 'DIGITISATION_TERMS', label: 'Terms of service (digitisation)', required: true },
  // Swiss pilot: the contract terms of Apollon Care AG, the seller of Swiss
  // orders (lib/digitisationMerchants.ts). Required for those orders only.
  { kind: 'CH_PILOT_TERMS', label: 'Terms of service - Switzerland (Apollon Care AG)', required: false },
  { kind: 'PRICE_POLICY', label: 'Prices, payment and refunds', required: false },
  { kind: 'USAGE_STORAGE_POLICY', label: 'Use and storage of your recordings', required: true },
  { kind: 'PACKING_GUIDE', label: 'Packing guide', required: false },
  { kind: 'CUSTOMS_NOTICE', label: 'Customs and import VAT', required: false },
  { kind: 'ORIGINALS_POLICY', label: 'Return, donation and recycling of originals', required: false },
] as const;

export type PolicyKind = (typeof POLICY_KINDS)[number]['kind'];
export const POLICY_FORMATS = ['MARKDOWN', 'PDF'] as const;
export const MAX_POLICY_PDF_BYTES = 20 * 1024 * 1024;
export const MAX_POLICY_MARKDOWN = 100_000;

export function isPolicyKind(kind: unknown): kind is PolicyKind {
  return POLICY_KINDS.some((entry) => entry.kind === kind);
}

export function policyLabel(kind: string): string {
  return POLICY_KINDS.find((entry) => entry.kind === kind)?.label ?? kind;
}

type Versioned = { kind: string; version: number; publishedAt: Date | null; effectiveAt: Date };

// The version customers see now: the newest published version (highest
// number) already in effect. A version published with a future date takes
// over on that date.
export function currentPolicy<T extends Versioned>(versions: T[], kind: string, now = new Date()): T | null {
  return (
    versions
      .filter((doc) => doc.kind === kind && doc.publishedAt && doc.publishedAt <= now && doc.effectiveAt <= now)
      .sort((a, b) => b.version - a.version)[0] ?? null
  );
}

// The version that takes over later, if one is scheduled.
export function upcomingPolicy<T extends Versioned>(versions: T[], kind: string, now = new Date()): T | null {
  return (
    versions
      .filter((doc) => doc.kind === kind && doc.publishedAt && doc.effectiveAt > now)
      .sort((a, b) => a.effectiveAt.getTime() - b.effectiveAt.getTime())[0] ?? null
  );
}

export function isPdf(bytes: Buffer): boolean {
  return bytes.subarray(0, 5).toString('latin1') === '%PDF-';
}
