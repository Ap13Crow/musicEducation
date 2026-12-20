import { createHmac, timingSafeEqual } from 'crypto';

// Short-lived signed links for files that a browser fetches without a
// bearer token (<a href>, downloads): the ZIP of an order's recordings. The
// GraphQL field that hands one out has already checked the viewer; the
// route only checks the signature. Also the ZIP of a person's private
// recordings (lib/recordingsZip.ts). Same scheme as
// lib/libraryVisibility.ts mediaToken: "?t=<expires>.<signature>".

export type LinkScope = 'order-zip' | 'recordings-zip' | 'return-label';

const TTL_SECONDS: Record<LinkScope, number> = {
  'order-zip': 6 * 60 * 60,
  'recordings-zip': 6 * 60 * 60,
  'return-label': 6 * 60 * 60,
};

function signature(scope: LinkScope, id: string, expires: number): string {
  return createHmac('sha256', process.env.JWT_SECRET ?? '').update(`${scope}:${id}:${expires}`).digest('base64url');
}

export function linkToken(scope: LinkScope, id: string, now = Date.now()): string {
  const expires = Math.floor(now / 1000) + TTL_SECONDS[scope];
  return `${expires}.${signature(scope, id, expires)}`;
}

export function verifyLinkToken(scope: LinkScope, id: string, token: unknown, now = Date.now()): boolean {
  if (typeof token !== 'string' || !process.env.JWT_SECRET) return false;
  const [expiresText, given] = token.split('.');
  const expires = Number(expiresText);
  if (!Number.isInteger(expires) || !given || expires < Math.floor(now / 1000)) return false;
  const expected = Buffer.from(signature(scope, id, expires));
  const actual = Buffer.from(given);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
