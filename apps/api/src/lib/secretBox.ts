import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

// Encrypts secrets the admin enters in the back office (courier API keys,
// webhook secrets) before they are stored: AES-256-GCM with a key from
// SETTINGS_ENCRYPTION_KEY (k8s Secret application-runtime). Losing that key
// makes the stored secrets unreadable - they then have to be entered again.
//
// Stored format: "v1:<iv>:<tag>:<ciphertext>", each part base64url.

export class SecretBoxError extends Error {}

function key(): Buffer {
  const raw = process.env.SETTINGS_ENCRYPTION_KEY?.trim();
  if (!raw || raw.length < 32) {
    throw new SecretBoxError('SETTINGS_ENCRYPTION_KEY is not set (at least 32 characters) - secrets cannot be stored.');
  }
  // Any long random string works; hashing gives exactly 32 bytes.
  return createHash('sha256').update(raw, 'utf8').digest();
}

export function secretBoxConfigured(): boolean {
  try {
    key();
    return true;
  } catch {
    return false;
  }
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join(':');
}

export function decryptSecret(stored: string): string {
  const [version, iv, tag, ciphertext] = stored.split(':');
  if (version !== 'v1' || !iv || !tag || ciphertext === undefined) throw new SecretBoxError('Unknown secret format.');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
  } catch (error) {
    if (error instanceof SecretBoxError) throw error;
    throw new SecretBoxError('The secret cannot be decrypted - was SETTINGS_ENCRYPTION_KEY changed?');
  }
}

export function lastFour(secret: string): string {
  return secret.trim().slice(-4);
}
