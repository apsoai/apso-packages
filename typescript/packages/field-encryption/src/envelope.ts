import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { FieldEncryptionError } from './errors';
import {
  assertKey,
  assertKeyVersion,
  assertString,
  decodeBase64url,
  isKeyVersionText,
  IV_LENGTH,
  TAG_LENGTH,
} from './validation';

const FORMAT = 'v1';
const ALGORITHM = 'aes-256-gcm';
const RESERVED_PREFIX = /^v[0-9]+:/;

interface ParsedEnvelope {
  header: string;
  keyVersion: number;
  iv: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

type ParseResult = { ok: true; envelope: ParsedEnvelope } | { ok: false; error: string };

export type EnvelopeMetadataResult =
  | { ok: true; keyVersion: number }
  | { ok: false; error: string; reservedPrefix: boolean };

function parseEnvelope(value: unknown): ParseResult {
  if (typeof value !== 'string') return { ok: false, error: 'unknown envelope format' };
  const parts = value.split(':');
  if (parts.length !== 5 || parts[0] !== FORMAT) {
    return { ok: false, error: 'unknown envelope format' };
  }
  const [format, version, ivText, ciphertextText, tagText] = parts;
  if (!isKeyVersionText(version)) return { ok: false, error: 'malformed envelope' };
  const iv = decodeBase64url(ivText, IV_LENGTH);
  const ciphertext = decodeBase64url(ciphertextText);
  const tag = decodeBase64url(tagText, TAG_LENGTH);
  if (!iv || !ciphertext || !tag) return { ok: false, error: 'malformed envelope' };
  return {
    ok: true,
    envelope: { header: `${format}:${version}`, keyVersion: Number(version), iv, ciphertext, tag },
  };
}

/**
 * Encrypts a UTF-8 string with AES-256-GCM. Returns
 * `v1:<keyVersion>:<iv>:<ciphertext>:<tag>` with each binary part in
 * unpadded base64url. The header `v1:<keyVersion>` is the GCM AAD.
 */
export function encryptValue(plaintext: string, dataKey: Buffer, keyVersion: number): string {
  assertKey(dataKey, 'data key');
  assertKeyVersion(keyVersion);
  assertString(plaintext, 'plaintext');
  const header = `${FORMAT}:${keyVersion}`;
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, dataKey, iv, { authTagLength: TAG_LENGTH });
  cipher.setAAD(Buffer.from(header, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [header, iv.toString('base64url'), ciphertext.toString('base64url'), tag.toString('base64url')].join(':');
}

/** Decrypts an envelope that encryptValue wrote. Throws FieldEncryptionError on any failure. */
export function decryptValue(envelope: string, dataKey: Buffer): string {
  assertKey(dataKey, 'data key');
  const parsed = parseEnvelope(envelope);
  if (!parsed.ok) throw new FieldEncryptionError(parsed.error);
  const { header, iv, ciphertext, tag } = parsed.envelope;
  try {
    const decipher = createDecipheriv(ALGORITHM, dataKey, iv, { authTagLength: TAG_LENGTH });
    decipher.setAAD(Buffer.from(header, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new FieldEncryptionError('authentication failed');
  }
}

/** True when the value parses as a v1 envelope. Does not decrypt and never throws. */
export function isEncrypted(value: unknown): boolean {
  try {
    return parseEnvelope(value).ok;
  } catch {
    return false;
  }
}

/**
 * Parses envelope metadata without decrypting. Flags strings that start with a
 * reserved `v<digits>:` prefix so backfill rejects them instead of encrypting them.
 */
export function parseEnvelopeMetadata(value: unknown): EnvelopeMetadataResult {
  const parsed = parseEnvelope(value);
  if (parsed.ok) {
    return { ok: true, keyVersion: parsed.envelope.keyVersion };
  }
  return {
    ok: false,
    error: parsed.error,
    reservedPrefix: typeof value === 'string' && RESERVED_PREFIX.test(value),
  };
}
