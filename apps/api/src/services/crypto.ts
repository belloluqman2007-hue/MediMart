import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import argon2 from 'argon2';
export const argonOptions = {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
  hashLength: 32,
} as const;
export const hashPassword = (password: string) => argon2.hash(password, argonOptions);
export const verifyPassword = (hash: string, password: string) => argon2.verify(hash, password);
export const opaqueToken = () => randomBytes(32).toString('hex');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export function secureEqual(left: string, right: string): boolean {
  // Hash to fixed-length buffers before constant-time comparison.
  return timingSafeEqual(Buffer.from(hashToken(left), 'hex'), Buffer.from(hashToken(right), 'hex'));
}
export const csrfForToken = (token: string) => hashToken(`medimart:csrf:${token}`);

// --- At-rest protection for stored third-party credentials --------------------------------
//
// Google Drive backup keeps an OAuth refresh token on the shop computer. That token is a
// credential: anyone who copies it can read the shop's backup folder in Drive. It is therefore
// never stored as plaintext. AES-256-GCM gives confidentiality and detects tampering; the key
// lives outside the database (a key file or an environment secret), so a copy of the SQLite file
// alone is useless.

const CIPHER_PREFIX = 'v1';

/** Derive a 32-byte key from the configured secret material. */
function encryptionKey(secret: string) {
  if (secret.trim().length < 32)
    throw new Error('The credential encryption secret must be at least 32 characters.');
  return scryptSync(secret, 'medimart-credentials-v1', 32);
}

export function encryptSecret(plaintext: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    CIPHER_PREFIX,
    iv.toString('base64'),
    tag.toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
}

export function decryptSecret(value: string | null, secret: string): string | null {
  if (!value) return null;
  const [prefix, iv, tag, payload] = value.split(':');
  if (prefix !== CIPHER_PREFIX || !iv || !tag || payload === undefined)
    throw new Error('The stored credential has an unrecognised format.');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    encryptionKey(secret),
    Buffer.from(iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(payload, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/** A short, non-reversible fingerprint of a secret, safe to show in diagnostics. */
export const secretFingerprint = (value: string) => hashToken(value).slice(0, 8);
