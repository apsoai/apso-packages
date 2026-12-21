# @apso/field-encryption

Pure functions for field-level encryption in Apso services. The package encrypts a field value, makes a blind index for exact-match search and wraps a per-tenant data key. The envelope, blind index and local dev provider use only Node `crypto`. The AWS KMS and GCP KMS providers need their cloud SDK, which is an optional peer dependency, so a service installs only the SDK of its own cloud.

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

class AwsKmsProvider implements KmsProvider {
  constructor(options: { keyId: string; region?: string });
}

class GcpKmsProvider implements KmsProvider {
  constructor(options: { keyName: string });
}

function createKmsProvider(options?: { env?: NodeJS.ProcessEnv }): KmsProvider

class FieldEncryptionError extends Error {
  cause?: unknown;
}
```

- Data keys and index keys must be a `Buffer` of 32 bytes.
- Every failure throws `FieldEncryptionError`. The messages are `data key must be 32 bytes`, `index key must be 32 bytes`, `key version must be a positive integer`, `plaintext must be a string`, `value must be a string`, `unknown envelope format`, `malformed envelope` and `authentication failed`. A message never contains a plaintext, a key, a ciphertext or Node error text.
- `isEncrypted` checks the format only. It does not decrypt and never throws.

## LocalDevKmsProvider

> **Warning:** Use `LocalDevKmsProvider` only for local development and tests. It keeps the master key in an environment variable, so it gives no protection that a real KMS gives. It throws when `NODE_ENV` is `production`.

- Set `FIELD_ENCRYPTION_LOCAL_KEY` to the standard base64 of 32 random bytes, for example the output of `openssl rand -base64 32`.
- A wrapped key has the format `ldk1:<iv>:<ciphertext>:<tag>` (AES-256-GCM, AAD `ldk1`, unpadded base64url).
- `unwrapKey` rejects with `unknown wrapped key format`, `malformed wrapped key` or `authentication failed`.

## AwsKmsProvider

Install the SDK in the service: `npm install @aws-sdk/client-kms`.

- `keyId` is a key ID, key ARN, alias name or alias ARN of a symmetric KMS key. The caller needs `kms:Encrypt` and `kms:Decrypt` on it.
- `region` goes to `KMSClient`. When it is unset, the SDK uses its default region chain.
- A wrapped key has the format `awskms1:<ciphertext>`, where `<ciphertext>` is the unpadded base64url of the KMS `CiphertextBlob`.

## GcpKmsProvider

Install the SDK in the service: `npm install @google-cloud/kms`.

- `keyName` is the crypto key resource name, `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>`. The caller needs `cloudkms.cryptoKeyVersions.useToEncrypt` and `useToDecrypt` on it.
- The client uses Application Default Credentials.
- A wrapped key has the format `gcpkms1:<ciphertext>`, where `<ciphertext>` is the unpadded base64url of the KMS ciphertext.

## Cloud provider errors

- Each provider loads its SDK when it is constructed. Importing the package never loads an SDK.
- If the SDK is not installed, the constructor throws `FIELD_ENCRYPTION_KMS_PROVIDER=<provider> requires '<pkg>'; run npm install <pkg>`. If the SDK is installed but fails to load, it throws `failed to load '<pkg>'` with the load error as `cause`.
- `unwrapKey` rejects with `unknown wrapped key format` or `malformed wrapped key` before any KMS call. `wrapKey` rejects with `data key must be 32 bytes` before any KMS call.
- A failed KMS call rejects with `AWS KMS wrap failed: <name>` or `AWS KMS unwrap failed: <name>`, where `<name>` is the AWS error name, such as `AccessDeniedException`. For GCP, it is `GCP KMS wrap failed: <status>` or `GCP KMS unwrap failed: <status>`, where `<status>` is the gRPC status name, such as `PERMISSION_DENIED`. An unexpected error gives `UNKNOWN`. The SDK error is kept as `cause`. Its message text is never copied into the message.
- An empty ciphertext from KMS gives `... wrap failed: empty ciphertext`. A plaintext that is not 32 bytes gives `... unwrap failed: data key must be 32 bytes`.

## createKmsProvider

`createKmsProvider()` reads `process.env`, or `options.env` when it is given, and returns one provider.

| Variable | Use |
|---|---|
| `FIELD_ENCRYPTION_KMS_PROVIDER` | `aws`, `gcp` or `local`. Required. |
| `FIELD_ENCRYPTION_AWS_KMS_KEY_ID` | The AWS KMS key. Required for `aws`. |
| `AWS_REGION` | The AWS region for `aws`. |
| `FIELD_ENCRYPTION_GCP_KMS_KEY_NAME` | The GCP crypto key resource name. Required for `gcp`. |
| `FIELD_ENCRYPTION_LOCAL_KEY` | The local master key for `local`. See LocalDevKmsProvider. |

- An unset provider gives `FIELD_ENCRYPTION_KMS_PROVIDER must be one of aws, gcp, local`. Another value gives `unknown KMS provider "<value>"; valid values: aws, gcp, local`.
- A missing key variable gives an error that names the variable. The factory checks it before it loads the SDK.

## Known limits

- The envelope AAD binds only the format and the key version. It does not bind a tenant, a field or a row.
- `KmsProvider` has no encryption context argument yet.
