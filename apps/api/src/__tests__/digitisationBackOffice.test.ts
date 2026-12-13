import { SecretBoxError, decryptSecret, encryptSecret, lastFour, secretBoxConfigured } from '../lib/secretBox';
import { LabInputError, routeToLab, validateLabInput } from '../lib/digitisationLabs';
import { currentPolicy, isPdf, upcomingPolicy } from '../lib/policyDocuments';
import { EmailTemplateError, renderEmailTemplate, resolveEmailTemplate, validateEmailTemplate } from '../lib/digitisationEmailTemplates';
import { checkKeyForMode, testLogisticsKey } from '../lib/logisticsCredentials';
import { redactSetting } from '../lib/adminAudit';

const KEY = 'a-long-random-settings-encryption-key-for-tests-0123456789';

describe('secret box', () => {
  const original = process.env.SETTINGS_ENCRYPTION_KEY;
  afterEach(() => {
    process.env.SETTINGS_ENCRYPTION_KEY = original;
  });

  it('round-trips a secret and never stores it in clear text', () => {
    process.env.SETTINGS_ENCRYPTION_KEY = KEY;
    const stored = encryptSecret('EZTK1234567890abcd');
    expect(stored.startsWith('v1:')).toBe(true);
    expect(stored).not.toContain('EZTK');
    expect(decryptSecret(stored)).toBe('EZTK1234567890abcd');
    expect(encryptSecret('EZTK1234567890abcd')).not.toBe(stored); // random IV
    expect(lastFour('EZTK1234567890abcd')).toBe('abcd');
  });

  it('refuses tampered ciphertext and a changed key', () => {
    process.env.SETTINGS_ENCRYPTION_KEY = KEY;
    const stored = encryptSecret('secret');
    const parts = stored.split(':');
    parts[3] = Buffer.from('other').toString('base64url');
    expect(() => decryptSecret(parts.join(':'))).toThrow(SecretBoxError);
    process.env.SETTINGS_ENCRYPTION_KEY = `${KEY}-rotated`;
    expect(() => decryptSecret(stored)).toThrow('SETTINGS_ENCRYPTION_KEY');
  });

  it('will not store secrets without a key', () => {
    delete process.env.SETTINGS_ENCRYPTION_KEY;
    expect(secretBoxConfigured()).toBe(false);
    expect(() => encryptSecret('x')).toThrow('SETTINGS_ENCRYPTION_KEY');
  });
});

describe('digitisation labs', () => {
  const full = {
    enabled: true,
    name: 'Lab CH',
    street1: 'Musterstrasse 1',
    postalCode: '8000',
    city: 'Zürich',
    phone: '+41 44 000 00 00',
    email: 'lab@example.ch',
    routingCountries: ['ch', 'FR', 'FR'],
    pickupDays: [5, 1, 1, 9],
    pickupLeadDays: 2,
    parcelPresets: [{ name: 'Big', maxItems: 30, lengthCm: 40, widthCm: 35, heightCm: 35, weightKg: 10 }, { name: 'Small', maxItems: 10, lengthCm: 35, widthCm: 25, heightCm: 15, weightKg: 3 }],
  };

  it('cleans an open lab', () => {
    const lab = validateLabInput('CH', full);
    expect(lab.routingCountries).toEqual(['CH', 'FR']);
    expect(lab.pickupDays).toEqual([1, 5]);
    expect(lab.parcelPresets.map((preset) => preset.name)).toEqual(['Small', 'Big']);
  });

  it('opens a lab without pickup days or courier services (drop-off shipping)', () => {
    expect(() => validateLabInput('CH', { ...full, pickupDays: [], routingCountries: [], inboundServices: [], returnServices: [] })).not.toThrow();
  });

  it('needs everything a label needs before a lab opens', () => {
    expect(() => validateLabInput('CH', { ...full, street1: '' })).toThrow('street');
    expect(() => validateLabInput('US', { ...full, routingCountries: ['US'] })).toThrow('state');
    expect(() => validateLabInput('CH', { ...full, parcelPresets: [] })).toThrow('parcel preset');
    expect(() => validateLabInput('CH', { ...full, enabled: false, street1: '', parcelPresets: [] })).not.toThrow();
  });

  it('refuses countries we do not collect from and bad contact data', () => {
    expect(() => validateLabInput('CH', { ...full, routingCountries: ['IT'] })).toThrow(LabInputError);
    expect(() => validateLabInput('CH', { ...full, email: 'nope' })).toThrow('e-mail');
    expect(() => validateLabInput('CH', { ...full, phone: 'call me' })).toThrow('phone');
    expect(() => validateLabInput('CH', { ...full, parcelPresets: [{ ...full.parcelPresets[0], weightKg: 500 }] })).toThrow('weightKg');
  });

  it('accepts only EasyPost courier names for pickup and return services', () => {
    const lab = validateLabInput('CH', { ...full, inboundServices: ['USPS:GroundAdvantage', 'DHLExpress', 'USPS:GroundAdvantage'], returnServices: ['UPS:Ground'] });
    expect(lab.inboundServices).toEqual(['USPS:GroundAdvantage', 'DHLExpress']);
    expect(lab.returnServices).toEqual(['UPS:Ground']);
    expect(() => validateLabInput('CH', { ...full, inboundServices: ['UPS Ground'] })).toThrow('not an EasyPost name');
    expect(() => validateLabInput('CH', { ...full, returnServices: ['USPS Priority Mail'] })).toThrow('not an EasyPost name');
    expect(() => validateLabInput('CH', { ...full, inboundServices: ['USPS:Priority:Mail'] })).toThrow(LabInputError);
    expect(() => validateLabInput('CH', { ...full, inboundServices: [':Priority'] })).toThrow(LabInputError);
  });

  it('routes to an open lab, preferring one in the same country', () => {
    const ch = { code: 'CH', enabled: true, country: 'CH', routingCountries: ['US', 'FR', 'DE', 'GB', 'CH'] };
    const us = { code: 'US', enabled: false, country: 'US', routingCountries: ['US'] };
    expect(routeToLab([ch, us], 'US')?.code).toBe('CH');
    expect(routeToLab([ch, { ...us, enabled: true }], 'US')?.code).toBe('US');
    expect(routeToLab([ch, { ...us, enabled: true }], 'FR')?.code).toBe('CH');
    expect(routeToLab([{ ...ch, enabled: false }, us], 'DE')).toBeNull();
  });
});

describe('policy documents', () => {
  const now = new Date('2027-01-10T00:00:00Z');
  const doc = (version: number, publishedAt: string | null, effectiveAt: string) => ({
    kind: 'DIGITISATION_TERMS',
    version,
    publishedAt: publishedAt ? new Date(publishedAt) : null,
    effectiveAt: new Date(effectiveAt),
  });

  it('shows the newest published version in force, not drafts or future ones', () => {
    const versions = [doc(1, '2026-12-01', '2026-12-01'), doc(2, '2027-01-01', '2027-01-01'), doc(3, null, '2027-01-01'), doc(4, '2027-01-05', '2027-02-01')];
    expect(currentPolicy(versions, 'DIGITISATION_TERMS', now)?.version).toBe(2);
    expect(upcomingPolicy(versions, 'DIGITISATION_TERMS', now)?.version).toBe(4);
    expect(currentPolicy(versions, 'PACKING_GUIDE', now)).toBeNull();
  });

  it('recognises PDFs by their header', () => {
    expect(isPdf(Buffer.from('%PDF-1.7\n...'))).toBe(true);
    expect(isPdf(Buffer.from('<html>'))).toBe(false);
  });
});

describe('e-mail templates', () => {
  it('accepts known placeholders and renders them', () => {
    const clean = validateEmailTemplate('PICKUP_BOOKED', ' Pickup on  {{pickupDate}} ', 'Hi {{ name }}, {{carrier}} comes.');
    expect(clean.subject).toBe('Pickup on {{pickupDate}}');
    expect(renderEmailTemplate(clean.intro, { name: 'Ada', carrier: 'DHL' })).toBe('Hi Ada, DHL comes.');
  });

  it('refuses unknown or unclosed placeholders and empty texts', () => {
    expect(() => validateEmailTemplate('PICKUP_BOOKED', 'Hi {{ticketNumber}}', 'x')).toThrow('Unknown placeholder {{ticketNumber}}');
    expect(() => validateEmailTemplate('PICKUP_BOOKED', 'Hi {{name', 'x')).toThrow('not closed');
    expect(() => validateEmailTemplate('PICKUP_BOOKED', '', 'x')).toThrow(EmailTemplateError);
    expect(() => validateEmailTemplate('NOPE', 'a', 'b')).toThrow('Unknown e-mail');
  });

  it('falls back to the default for a missing or broken stored template', () => {
    expect(resolveEmailTemplate('FILES_READY', null).isDefault).toBe(true);
    expect(resolveEmailTemplate('FILES_READY', '{"subject":"x {{bogus}}","intro":"y"}').isDefault).toBe(true);
    expect(resolveEmailTemplate('FILES_READY', '{"subject":"Ready","intro":"Hi {{name}}"}')).toEqual({ subject: 'Ready', intro: 'Hi {{name}}', isDefault: false });
  });
});

describe('logistics keys', () => {
  it('keeps test and live keys apart', () => {
    expect(checkKeyForMode('EASYPOST', 'TEST', 'EZTKabc')).toBeNull();
    expect(checkKeyForMode('EASYPOST', 'TEST', 'EZAKabc')).toMatch(/live key/);
    expect(checkKeyForMode('EASYPOST', 'LIVE', 'sk_live_x')).toMatch(/starts with EZAK/);
  });

  it('reports the connection test result', async () => {
    const fake = (status: number) => (async () => ({ ok: status < 300, status })) as unknown as typeof fetch;
    await expect(testLogisticsKey('EASYPOST', 'EZTKx', fake(200))).resolves.toEqual({ ok: true, message: 'Connected to EasyPost.' });
    await expect(testLogisticsKey('EASYPOST', 'EZTKx', fake(401))).resolves.toMatchObject({ ok: false, message: expect.stringContaining('refused') });
    const failing = (async () => {
      throw new Error('ENOTFOUND');
    }) as unknown as typeof fetch;
    await expect(testLogisticsKey('EASYPOST', 'EZTKx', failing)).resolves.toMatchObject({ ok: false, message: expect.stringContaining('ENOTFOUND') });
  });

  it('never writes secrets to the audit log', () => {
    expect(redactSetting('stripe.webhookSecret', 'whsec_abcdef1234')).toBe('…1234');
    expect(redactSetting('digitisation.enabled', 'true')).toBe('true');
  });
});
