// The admin banner "Protect your admin account" showed to every admin, even
// with a passkey set up (2026-12-20). It now asks Keycloak which credentials
// the user has.
import { keycloakHasSecondFactor } from '../lib/keycloakAdmin';

describe('keycloakHasSecondFactor', () => {
  const env = { ...process.env };
  const realFetch = global.fetch;
  let credentials: Array<{ type: string }> | null = [];

  beforeEach(() => {
    process.env.KEYCLOAK_ISSUER = 'https://auth.test/realms/mmc';
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'client';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    global.fetch = jest.fn(async (url: any) => {
      if (String(url).endsWith('/protocol/openid-connect/token')) return new Response(JSON.stringify({ access_token: 't', expires_in: 300 }), { status: 200 });
      if (String(url) === 'https://auth.test/admin/realms/mmc/users/kc-1/credentials') {
        return credentials ? new Response(JSON.stringify(credentials), { status: 200 }) : new Response('down', { status: 503 });
      }
      return new Response('not found', { status: 404 });
    }) as any;
  });
  afterEach(() => {
    process.env = { ...env };
    global.fetch = realFetch;
  });

  it.each([
    [[{ type: 'password' }, { type: 'webauthn' }], true],
    [[{ type: 'password' }, { type: 'webauthn-passwordless' }], true],
    [[{ type: 'password' }, { type: 'otp' }], true],
    [[{ type: 'password' }], false],
  ])('%j -> %s', async (list, expected) => {
    credentials = list;
    expect(await keycloakHasSecondFactor('kc-1')).toBe(expected);
  });

  it('is unknown (null) when Keycloak cannot be asked, so no wrong warning shows', async () => {
    credentials = null;
    expect(await keycloakHasSecondFactor('kc-1')).toBeNull();
    delete process.env.KEYCLOAK_ADMIN_CLIENT_SECRET;
    expect(await keycloakHasSecondFactor('kc-1')).toBeNull();
  });
});
