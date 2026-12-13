// Customer-facing legal documents, versioned in PolicyDocument and edited in
// Admin > Legal pages (terms of use, privacy policy) and Admin > Digitisation >
// Documents (the rest): the platform's terms of use and privacy
// policy (shown at /terms and /privacy) and the documents of the
// digitisation service. Pure helpers, unit-tested.

export const POLICY_KINDS = [
  { kind: 'PLATFORM_TERMS', label: 'Terms of use (/terms)', required: false },
  { kind: 'PRIVACY_POLICY', label: 'Privacy policy (/privacy)', required: false },
  { kind: 'DIGITISATION_TERMS', label: 'Terms of service (digitisation)', required: true },
  // Former Swiss pilot terms. Since 2026-12-13 Bruneau Music & Media Group
  // LLC sells every order under DIGITISATION_TERMS; kept for old versions.
  { kind: 'CH_PILOT_TERMS', label: 'Former Swiss pilot terms (no longer used)', required: false },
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
