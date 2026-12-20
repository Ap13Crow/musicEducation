import type { DefaultSession } from 'next-auth';
import type { AppRole } from '@/lib/roles';

declare module 'next-auth' {
  interface Session extends DefaultSession {
    accessToken?: string;
    roles: AppRole[];
    error?: 'RefreshAccessTokenError';
    // Keycloak given_name / family_name.
    givenName?: string;
    familyName?: string;
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    accessToken?: string;
    accessTokenExpires?: number;
    idToken?: string;
    refreshToken?: string;
    roles?: AppRole[];
    error?: 'RefreshAccessTokenError';
  }
}
