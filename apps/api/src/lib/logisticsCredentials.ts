import { decryptSecret } from './secretBox.js';

// Courier API keys. The admin enters them in Admin > Digitisation >
// Logistics API keys (encrypted in IntegrationCredential). If none is
// stored, the env var of the k8s Secret is used, so either way works.

export const LOGISTICS_PROVIDERS = [
  {
    provider: 'EASYPOST',
    label: 'EasyPost (DHL Express, UPS, USPS)',
    env: { TEST: 'EASYPOST_TEST_API_KEY', LIVE: 'EASYPOST_API_KEY' },
    webhookEnv: 'EASYPOST_WEBHOOK_SECRET',
    keyPrefix: { TEST: 'EZTK', LIVE: 'EZAK' },
  },
] as const;

export type LogisticsProvider = (typeof LOGISTICS_PROVIDERS)[number]['provider'];
export type CredentialMode = 'TEST' | 'LIVE';
export const CREDENTIAL_MODES: CredentialMode[] = ['TEST', 'LIVE'];

export const modeSettingKey = (provider: string) => `logistics.${provider}.mode`;

export function providerDefinition(provider: string) {
  return LOGISTICS_PROVIDERS.find((entry) => entry.provider === provider) ?? null;
}

// A key of the wrong kind for the mode (EasyPost: EZTK… test, EZAK… live)
// is refused, so a live key is never used for test labels or vice versa.
export function checkKeyForMode(provider: LogisticsProvider, mode: CredentialMode, apiKey: string): string | null {
  const definition = providerDefinition(provider)!;
  const expected = definition.keyPrefix[mode];
  const other = definition.keyPrefix[mode === 'TEST' ? 'LIVE' : 'TEST'];
  if (apiKey.startsWith(other)) return `This is a ${mode === 'TEST' ? 'live' : 'test'} key (${other}…) - save it under ${mode === 'TEST' ? 'Live' : 'Test'}.`;
  if (!apiKey.startsWith(expected)) return `An EasyPost ${mode.toLowerCase()} key starts with ${expected}.`;
  return null;
}

type CredentialPrisma = {
  adminSetting: { findUnique(args: any): Promise<{ value: string } | null> };
  integrationCredential: { findUnique(args: any): Promise<{ secretCiphertext: string; webhookCiphertext: string | null } | null> };
};

export async function activeMode(prisma: CredentialPrisma, provider: LogisticsProvider): Promise<CredentialMode> {
  const setting = await prisma.adminSetting.findUnique({ where: { key: modeSettingKey(provider) } });
  return setting?.value === 'LIVE' ? 'LIVE' : 'TEST';
}

// The API key to call the provider with (stored key first, then env), or
// null if none is configured for the mode.
export async function logisticsApiKey(
  prisma: CredentialPrisma,
  provider: LogisticsProvider,
  mode?: CredentialMode,
): Promise<{ apiKey: string; mode: CredentialMode; source: 'database' | 'environment' } | null> {
  const useMode = mode ?? (await activeMode(prisma, provider));
  const stored = await prisma.integrationCredential.findUnique({ where: { provider_mode: { provider, mode: useMode } } });
  if (stored) return { apiKey: decryptSecret(stored.secretCiphertext), mode: useMode, source: 'database' };
  const fromEnv = process.env[providerDefinition(provider)!.env[useMode]]?.trim();
  return fromEnv ? { apiKey: fromEnv, mode: useMode, source: 'environment' } : null;
}

export async function logisticsWebhookSecret(prisma: CredentialPrisma, provider: LogisticsProvider): Promise<string | null> {
  const mode = await activeMode(prisma, provider);
  const stored = await prisma.integrationCredential.findUnique({ where: { provider_mode: { provider, mode } } });
  if (stored?.webhookCiphertext) return decryptSecret(stored.webhookCiphertext);
  return process.env[providerDefinition(provider)!.webhookEnv]?.trim() || null;
}

// "Test connection": a cheap authenticated read. EasyPost answers 200 for a
// valid key and 401 for a wrong one.
export async function testLogisticsKey(
  provider: LogisticsProvider,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; message: string }> {
  if (provider !== 'EASYPOST') return { ok: false, message: 'Unknown provider.' };
  try {
    const response = await fetchImpl('https://api.easypost.com/v2/addresses?page_size=1', {
      headers: { authorization: `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return { ok: true, message: 'Connected to EasyPost.' };
    if (response.status === 401 || response.status === 403) return { ok: false, message: 'EasyPost refused the key (wrong or revoked).' };
    return { ok: false, message: `EasyPost answered HTTP ${response.status}.` };
  } catch (error: any) {
    return { ok: false, message: `EasyPost could not be reached: ${error?.message ?? 'network error'}.` };
  }
}
