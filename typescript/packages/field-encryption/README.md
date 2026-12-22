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
- The crypto functions and KMS providers throw `FieldEncryptionError`. `TenantKeyService` also passes through errors from the `TenantKeyStore` unchanged. The messages are `data key must be 32 bytes`, `index key must be 32 bytes`, `key version must be a positive integer`, `plaintext must be a string`, `value must be a string`, `unknown envelope format`, `malformed envelope` and `authentication failed`. A message never contains a plaintext, a key, a ciphertext or Node error text.
- `isEncrypted` checks the format only. It does not decrypt and never throws.

## Tenant key store

`TenantKeyService` gives each tenant its own data key and index key. It makes a 32-byte key on the first use of a tenant, wraps it with the `KmsProvider` and stores only the wrapped key. It keeps unwrapped keys in an in-memory cache with a TTL, so repeated reads do not call the KMS.

```ts
import { TenantKeyService, encryptValue, blindIndex } from '@apso/field-encryption';
import { TypeOrmTenantKeyStore, TENANT_KEY_ENTITIES } from '@apso/field-encryption/typeorm';

const keys = new TenantKeyService({ kms, store: new TypeOrmTenantKeyStore(dataSource) });

const { key, keyVersion } = await keys.getCurrentDataKey(tenantId);
const envelope = encryptValue(ssn, key, keyVersion);

const index = await keys.getCurrentIndexKey(tenantId);
const ssnIndex = blindIndex(ssn, index.key, index.keyVersion);

// An older envelope names its key version.
const oldKey = await keys.getDataKey(tenantId, 1);
```

```ts
class TenantKeyService {
  constructor(options: { kms: KmsProvider; store: TenantKeyStore; cacheTtlMs?: number; now?: () => number });
  getCurrentDataKey(tenantId: string): Promise<{ key: Buffer; keyVersion: number }>;
  getCurrentIndexKey(tenantId: string): Promise<{ key: Buffer; keyVersion: number }>;
  getDataKey(tenantId: string, keyVersion: number): Promise<Buffer>;
  getIndexKey(tenantId: string, keyVersion: number): Promise<Buffer>;
}

interface TenantKeyStore {
  findLatest(kind: 'data' | 'index', tenantId: string): Promise<TenantKeyRecord | undefined>;
  findVersion(kind: 'data' | 'index', tenantId: string, keyVersion: number): Promise<TenantKeyRecord | undefined>;
  insert(kind: 'data' | 'index', row: { tenantId: string; keyVersion: number; wrappedKey: string }): Promise<'inserted' | 'conflict'>;
}
```

- The current key is the stored row with the highest key version for the tenant.
- `InMemoryTenantKeyStore` is for tests and local development. `TypeOrmTenantKeyStore` is in `@apso/field-encryption/typeorm`, so the package root does not load `typeorm`.
- When 2 processes make the first key of a tenant at the same time, the unique index rejects the second insert. The second process then reads and uses the key that the first process stored. The store must find a committed row on the next read.
- Concurrent calls for the same key in one process share 1 KMS call.
- Each caller gets its own copy of a key.
- The service makes these errors: `tenant id must be a non-empty string`, `cache TTL must be a non-negative integer`, `key version must be a positive integer`, `key version not found`, `data key must be 32 bytes` and `index key must be 32 bytes`. These messages never contain a tenant id, a key or a wrapped key. The service never logs.

### Cache rules

- `cacheTtlMs` defaults to 300000 (5 minutes). `0` turns off the cache, so each read calls the KMS.
- An entry expires when `now() >= expiresAt`. A read deletes an expired entry. There is no timer and no capacity limit.
- A failed KMS call or a failed store call is never cached. The next call tries again.

### Tables

The consuming service owns the migration. The package ships the TypeORM entities, but no migration. Add `TENANT_KEY_ENTITIES` to `TypeOrmModule.forFeature` or to the `DataSource` entities, then write the migration in the service.

> **Warning:** Do not expose these tables through a generated CRUD route. They hold the wrapped keys of every tenant.

`organization_data_keys` and `organization_index_keys` have the same shape:

| Column | Type | Notes |
|--------|------|-------|
| `id` | `uuid` | Primary key, generated |
| `tenant_id` | `text` | Not null |
| `key_version` | `int` | Not null, 1 for the first key |
| `wrapped_key` | `text` | Not null, the output of `KmsProvider.wrapKey` |
| `created_at` | `timestamptz` | Not null, set on insert |

- `organization_data_keys` has the unique index `UQ_organization_data_keys_tenant_version` on (`tenant_id`, `key_version`).
- `organization_index_keys` has the unique index `UQ_organization_index_keys_tenant_version` on (`tenant_id`, `key_version`).
- `TypeOrmTenantKeyStore` reads a Postgres unique violation (`23505`) on that index as a conflict. It rethrows every other error.

## NestJS and TypeORM

Register the key entities on the service DataSource and apply their migrations.
Import `FieldEncryptionModule.forRoot` with the manifest in the application module.

```ts
import type { FieldEncryptionManifest } from '@apso/field-encryption';
import { FieldEncryptionModule } from '@apso/field-encryption/nestjs';

const manifest = {
  Contact: {
    tenantColumn: 'organizationId',
    fields: [{ field: 'email', blindIndex: true }],
  },
} satisfies FieldEncryptionManifest;

const encryption = FieldEncryptionModule.forRoot({ manifest });
```

Use TypeORM entity and property names in the manifest.
Use text columns without defaults for protected fields and their optional `<field>_bidx` properties.
Set the tenant property to a nonempty string.
Include the tenant property in a query that selects encrypted fields.

Use `save` for updates and `save` or `insert` for new rows.
Include the tenant property on each write.
The subscriber rejects direct updates for configured entities.
Use entity queries to read decrypted values.
The subscriber returns legacy plaintext and null values as stored.
If the service uses domain events, exclude protected fields from the event mapper output.

Inject `FieldEncryptionSubscriber` and call `blindIndexFor(tenantId, entity, field, value)` to compute an exact-match filter.
Filter by the tenant and the matching `<field>_bidx` property.

The Nest module uses the default DataSource unless you supply `dataSourceToken`.
The module creates the configured KMS provider and the TypeORM tenant key store.
Supply `keys` to use a separate tenant key service.
Reserve connections for key-store queries when application writes use the same pool.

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
- An expired key stays in process memory until the next read of that cache entry or until garbage collection.
- The cache cannot erase copies of a key that callers keep.
- `TenantKeyService` has no rotate method yet.
