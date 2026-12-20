// The account's own postal address (2026-12-20): first and last name
// separately, any country, the known postal-code formats checked.
import { validateSavedAddress } from '../lib/postalAddress';

const BASE = { firstName: 'Heidi', lastName: 'Muster', street1: 'Bahnhofstrasse 1', postalCode: '8001', city: 'Zürich', country: 'ch' };

describe('validateSavedAddress', () => {
  it('cleans and keeps the fields', () => {
    expect(validateSavedAddress({ ...BASE, firstName: '  Heidi  Anna ', company: '', phone: '' })).toEqual({
      firstName: 'Heidi Anna', lastName: 'Muster', company: null, street1: 'Bahnhofstrasse 1', street2: null, postalCode: '8001', city: 'Zürich', region: null, country: 'CH', phone: null,
    });
  });
  it.each([
    [{ firstName: '' }, 'First name is missing'],
    [{ lastName: 'm@x' }, 'letters only'],
    [{ country: 'Switzerland' }, 'Choose a country'],
    [{ postalCode: '80011' }, 'postal code does not look right'],
    [{ country: 'US', postalCode: '10118' }, 'State or region is missing'],
    [{ phone: 'call me' }, 'phone number is not valid'],
    [{ street1: '<script>' }, 'not allowed'],
  ])('refuses %j', (patch, message) => {
    expect(() => validateSavedAddress({ ...BASE, ...patch })).toThrow(message as string);
  });
  it('accepts countries without a known format', () => {
    expect(validateSavedAddress({ ...BASE, country: 'SE', postalCode: '114 55' }).country).toBe('SE');
  });
});
