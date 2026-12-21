import { FieldEncryptionError } from './errors';

const KEY_LENGTH = 32;
const BASE64URL = /^[A-Za-z0-9_-]*$/;
const KEY_VERSION = /^[1-9][0-9]*$/;

export const IV_LENGTH = 12;
export const TAG_LENGTH = 16;

export function isValidKey(key: unknown): key is Buffer {
  return Buffer.isBuffer(key) && key.length === KEY_LENGTH;
}

export function assertKey(key: unknown, label: 'data key' | 'index key'): asserts key is Buffer {
  if (!isValidKey(key)) {
    throw new FieldEncryptionError(`${label} must be 32 bytes`);
  }
}

export function assertKeyVersion(keyVersion: unknown): asserts keyVersion is number {
  if (typeof keyVersion !== 'number' || !Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new FieldEncryptionError('key version must be a positive integer');
  }
}

/**
 * Throws when the value is not a string primitive. The message never holds the value.
 */
export function assertString(value: unknown, label: 'plaintext' | 'value'): asserts value is string {
  if (typeof value !== 'string') {
    throw new FieldEncryptionError(`${label} must be a string`);
  }
}

/** True when the text is a canonical decimal key version that is a safe integer of 1 or more. */
export function isKeyVersionText(text: string): boolean {
  return KEY_VERSION.test(text) && Number.isSafeInteger(Number(text));
}

/**
 * Decodes canonical unpadded base64url. Returns undefined when the text has a
 * character outside the base64url alphabet, padding or a non-canonical length.
 */
export function decodeBase64url(text: string, expectedLength?: number): Buffer | undefined {
  if (!BASE64URL.test(text)) return undefined;
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.toString('base64url') !== text) return undefined;
  if (expectedLength !== undefined && bytes.length !== expectedLength) return undefined;
  return bytes;
}
