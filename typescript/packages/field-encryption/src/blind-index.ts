import { createHmac } from 'crypto';
import { assertKey, assertKeyVersion, assertString } from './validation';

const BLIND_INDEX_PATTERN = /^b1:([1-9][0-9]*):([0-9a-f]{64})$/;

/**
 * Returns `b1:<keyVersion>:<hmac>`, where `<hmac>` is HMAC-SHA-256 of the
 * exact UTF-8 value with the index key, as 64 lowercase hex characters.
 * The value is not normalized.
 */
export function blindIndex(value: string, indexKey: Buffer, keyVersion: number): string {
  assertKey(indexKey, 'index key');
  assertKeyVersion(keyVersion);
  assertString(value, 'value');
  const hmac = createHmac('sha256', indexKey).update(value, 'utf8').digest('hex');
  return `b1:${keyVersion}:${hmac}`;
}

/**
 * Extracts the key version from a canonical `b1:<keyVersion>:<hmac>` blind index.
 * Returns undefined for any other input or unsafe integer version.
 */
export function getBlindIndexKeyVersion(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = BLIND_INDEX_PATTERN.exec(value);
  if (!match) return undefined;
  const version = Number(match[1]);
  return Number.isSafeInteger(version) ? version : undefined;
}
