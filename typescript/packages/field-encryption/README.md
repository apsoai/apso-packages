# @apso/field-encryption

Pure functions for field-level encryption in Apso services. The package encrypts a field value, makes a blind index for exact-match search and wraps a per-tenant data key. It uses only Node `crypto` and has no runtime dependencies.

## String formats

### Envelope

```
v1:<keyVersion>:<iv>:<ciphertext>:<tag>
```

- AES-256-GCM with a new random 12-byte IV for each call and a 16-byte auth tag.
- `<keyVersion>` is a decimal positive safe integer with no leading zero.
- `<iv>`, `<ciphertext>` and `<tag>` are unpadded base64url.
- The UTF-8 bytes of `v1:<keyVersion>` are the GCM additional authenticated data. A changed key version fails authentication.

### Blind index

```
b1:<keyVersion>:<hmac>
```

- `<hmac>` is HMAC-SHA-256 of the exact UTF-8 value with the index key, as 64 lowercase hex characters.
- The value is not normalized. `"Jane"`, `"jane"` and `" Jane"` give different indexes.

## API

```ts
encryptValue(plaintext: string, dataKey: Buffer, keyVersion: number): string
decryptValue(envelope: string, dataKey: Buffer): string
isEncrypted(value: unknown): boolean
blindIndex(value: string, indexKey: Buffer, keyVersion: number): string

interface KmsProvider {
  wrapKey(dataKey: Buffer): Promise<string>;
  unwrapKey(wrappedKey: string): Promise<Buffer>;
}

class LocalDevKmsProvider implements KmsProvider {
  constructor(options?: { env?: NodeJS.ProcessEnv });
}

class FieldEncryptionError extends Error {}
```

- Data keys and index keys must be a `Buffer` of 32 bytes.
- Every failure throws `FieldEncryptionError`. The messages are `data key must be 32 bytes`, `index key must be 32 bytes`, `key version must be a positive integer`, `plaintext must be a string`, `value must be a string`, `unknown envelope format`, `malformed envelope` and `authentication failed`. A message never contains a plaintext, a key, a ciphertext or Node error text.
- `isEncrypted` checks the format only. It does not decrypt and never throws.

## LocalDevKmsProvider

> **Warning:** Use `LocalDevKmsProvider` only for local development and tests. It keeps the master key in an environment variable, so it gives no protection that a real KMS gives. It throws when `NODE_ENV` is `production`.

- Set `FIELD_ENCRYPTION_LOCAL_KEY` to the standard base64 of 32 random bytes, for example the output of `openssl rand -base64 32`.
- A wrapped key has the format `ldk1:<iv>:<ciphertext>:<tag>` (AES-256-GCM, AAD `ldk1`, unpadded base64url).
- `unwrapKey` rejects with `unknown wrapped key format`, `malformed wrapped key` or `authentication failed`.

## Known limits

- The envelope AAD binds only the format and the key version. It does not bind a tenant, a field or a row.
- `KmsProvider` has no encryption context argument yet.
