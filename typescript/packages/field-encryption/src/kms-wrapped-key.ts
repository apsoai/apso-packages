import { FieldEncryptionError } from './errors';
import { decodeBase64url, isValidKey } from './validation';

/** Formats a KMS ciphertext as `<prefix>:<unpadded base64url>`. */
export function formatWrappedKey(prefix: string, ciphertext: Uint8Array): string {
  return `${prefix}:${Buffer.from(ciphertext).toString('base64url')}`;
}

/**
 * Reads the ciphertext from `<prefix>:<unpadded base64url>` before any KMS call.
 * A wrong prefix gives "unknown wrapped key format". An empty or non-canonical
 * body gives "malformed wrapped key".
 */
export function parseWrappedKey(prefix: string, wrappedKey: string): Buffer {
  const parts = typeof wrappedKey === 'string' ? wrappedKey.split(':') : [];
  if (parts.length !== 2 || parts[0] !== prefix) {
    throw new FieldEncryptionError('unknown wrapped key format');
  }
  const ciphertext = decodeBase64url(parts[1]);
  if (!ciphertext || ciphertext.length === 0) {
    throw new FieldEncryptionError('malformed wrapped key');
  }
  return ciphertext;
}

/** True for a non-empty byte array. */
export function isNonEmptyBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.length > 0;
}

/** Copies a KMS plaintext into a Buffer and checks that it is a 32-byte data key. */
export function toDataKey(value: unknown, failure: string): Buffer {
  const key = value instanceof Uint8Array ? Buffer.from(value) : undefined;
  if (!isValidKey(key)) {
    throw new FieldEncryptionError(`${failure}: data key must be 32 bytes`);
  }
  return key;
}
