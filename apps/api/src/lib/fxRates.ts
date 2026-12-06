import { logger } from '../utils/logger.js';

// Exchange rates for courier prices: EasyPost answers in the carrier
// account's currency (USD for the US accounts, maybe CHF/EUR for a Swiss
// DHL account), the order is in the customer's currency. Daily ECB
// reference rates (no key needed), cached for 12 hours; a fixed fallback
// table if the ECB cannot be reached. The shipping buffer covers drift.

export type FxTable = Record<string, number>; // units per 1 EUR

export const FALLBACK_FX: FxTable = { EUR: 1, USD: 1.08, GBP: 0.85, CHF: 0.94 };
const ECB_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';
const TTL_MS = 12 * 60 * 60 * 1000;

let cache: { table: FxTable; at: number } | null = null;

export function parseEcbXml(xml: string): FxTable {
  const table: FxTable = { EUR: 1 };
  for (const match of xml.matchAll(/currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]/g)) {
    const rate = Number(match[2]);
    if (rate > 0) table[match[1]] = rate;
  }
  return table;
}

export async function fxTable(fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<FxTable> {
  if (cache && now - cache.at < TTL_MS) return cache.table;
  try {
    const response = await fetchImpl(ECB_URL, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error(`ECB HTTP ${response.status}`);
    const table = parseEcbXml(await response.text());
    if (!table.USD || !table.GBP || !table.CHF) throw new Error('ECB rates incomplete');
    cache = { table, at: now };
    return table;
  } catch (error) {
    logger.warn({ error }, 'ECB exchange rates unavailable - using the fallback table');
    // Retry the ECB in an hour, not on every request.
    cache = { table: cache?.table ?? FALLBACK_FX, at: now - TTL_MS + 60 * 60 * 1000 };
    return cache.table;
  }
}

export function resetFxCache() {
  cache = null;
}

// Converts cents between currencies, rounding up to the cent.
export function convertCents(cents: number, from: string, to: string, table: FxTable): number {
  if (from === to) return cents;
  const fromRate = table[from];
  const toRate = table[to];
  if (!fromRate || !toRate) throw new Error(`No exchange rate for ${from} -> ${to}`);
  return Math.ceil((cents / fromRate) * toRate);
}
