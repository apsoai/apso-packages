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
interface RotatedTenantKeys {
  dataKeyVersion: number;
  indexKeyVersion: number;
}

interface TenantKeyPairInsert {
  data: { tenantId: string; keyVersion: number; wrappedKey: string };
  index: { tenantId: string; keyVersion: number; wrappedKey: string };
}

class TenantKeyService {
  constructor(options: { kms: KmsProvider; store: TenantKeyStore; cacheTtlMs?: number; now?: () => number });
  getCurrentDataKey(tenantId: string): Promise<{ key: Buffer; keyVersion: number }>;
  getCurrentIndexKey(tenantId: string): Promise<{ key: Buffer; keyVersion: number }>;
  getDataKey(tenantId: string, keyVersion: number): Promise<Buffer>;
  getIndexKey(tenantId: string, keyVersion: number): Promise<Buffer>;
  findCurrentDataKeyVersion(tenantId: string): Promise<number | undefined>;
  findCurrentIndexKeyVersion(tenantId: string): Promise<number | undefined>;
  getLookupIndexKeys(tenantId: string): Promise<{ key: Buffer; keyVersion: number }[]>;
  rotateTenantKey(tenantId: string): Promise<RotatedTenantKeys>;
}

interface TenantKeyStore {
  findLatest(kind: 'data' | 'index', tenantId: string): Promise<TenantKeyRecord | undefined>;
  findVersion(kind: 'data' | 'index', tenantId: string, keyVersion: number): Promise<TenantKeyRecord | undefined>;
  insert(kind: 'data' | 'index', row: { tenantId: string; keyVersion: number; wrappedKey: string }): Promise<'inserted' | 'conflict'>;
  findPrevious?(kind: 'data' | 'index', tenantId: string, beforeVersion: number): Promise<TenantKeyRecord | undefined>;
  insertPair?(pair: TenantKeyPairInsert): Promise<'inserted' | 'conflict'>;
}
```

- The current key is the stored row with the highest key version for the tenant.
- `InMemoryTenantKeyStore` is for tests and local development. `TypeOrmTenantKeyStore` is in `@apso/field-encryption/typeorm`, so the package root does not load `typeorm`.
- `findPrevious` and `insertPair` are optional on `TenantKeyStore` so existing custom stores stay compatible for reads and writes. `rotateTenantKey` requires `insertPair` and never falls back to sequential inserts. `getLookupIndexKeys` requires `findPrevious` and never falls back to `keyVersion - 1`.
- `rotateTenantKey(tenantId)` creates a new independent 32-byte data key and index key for one tenant, wraps both with `KmsProvider.wrapKey`, and inserts the pair atomically through `store.insertPair`. It returns `{ dataKeyVersion, indexKeyVersion }` without exposing raw key bytes. If a concurrent write causes a conflict with both winning rows present, it unwraps and accepts those winning rows. If the conflict is incomplete (for example, after a concurrent first-use insert), it retries once and otherwise throws `key rotation conflict`. Rotating a tenant with no existing keys creates version 1 data and index keys.
- `getLookupIndexKeys(tenantId)` returns `[current]` when the current index key is version 1 or no lower version exists, or `[current, previous]` where `previous` is the nearest lower stored index key version for that tenant (including across gaps).
- When 2 processes make the first key of a tenant at the same time, the unique index rejects the second insert. The second process then reads and uses the key that the first process stored. The store must find a committed row on the next read.
- Concurrent calls for the same key in one process share 1 KMS call.
- Each caller gets its own copy of a key.
- The service makes these errors: `tenant id must be a non-empty string`, `cache TTL must be a non-negative integer`, `key version must be a positive integer`, `key version not found`, `data key must be 32 bytes`, `index key must be 32 bytes`, `tenant key store does not support atomic rotation`, `tenant key store does not support previous key lookup` and `key rotation conflict`. These messages never contain a tenant id, a key or a wrapped key. The service never logs.

### Cache rules

- `cacheTtlMs` defaults to 300000 (5 minutes). `0` turns off the cache, so each read calls the KMS.
- An entry expires when `now() >= expiresAt`. A read deletes an expired entry. There is no timer and no capacity limit.
- A failed KMS call or a failed store call is never cached. The next call tries again.
- `rotateTenantKey` updates only the calling `TenantKeyService` instance's cache immediately (and prevents an in-flight earlier `loadCurrent` on that instance from downgrading `current`, even after TTL expiry). Other `TenantKeyService` instances keep using their cached current versions for writes and blind-index lookups until their `current` entry expires (or immediately when `cacheTtlMs` is `0`).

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
- `TypeOrmTenantKeyStore.findPrevious` queries the highest version strictly below `beforeVersion` (`LessThan(beforeVersion)` ordered descending). `TypeOrmTenantKeyStore.insertPair` inserts both rows inside one `dataSource.transaction`, rolls back and returns `'conflict'` on a `23505` violation for either table's unique index, and rethrows every other error unchanged after rollback.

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

Inject `FieldEncryptionSubscriber` and call `blindIndexFor(tenantId, entity, field, value)` to compute the current blind index, or `blindIndexesFor(tenantId, entity, field, value)` to compute exact-match filters for the current and previous index key versions (for example with TypeORM `In(indexes)`).
Call `subscriber.rotateTenantKey(tenantId)` to rotate one tenant's data and index keys.
Filter by the tenant and the matching `<field>_bidx` property.

> **Warning:** `blindIndexesFor` and `getLookupIndexKeys` cover only a two-version search window (the current index key version and the nearest lower stored version). After a second rotation (`v1 -> v2 -> v3`), lookups return only versions `3` and `2`:
>
> ```ts
> // After v1 -> v2: returns ['b1:2:...', 'b1:1:...'] (v1 and v2 rows match).
> // After v2 -> v3: returns ['b1:3:...', 'b1:2:...'] (untouched v1 rows stop matching).
> const indexes = await subscriber.blindIndexesFor(tenantId, 'Note', 'privateText', 'shared text');
> const rows = await notes.find({ where: { tenantId, privateText_bidx: In(indexes) } });
> ```
>
> Existing untouched `v1` rows remain readable via their stored `v1:1:` envelope key version, but they stop matching blind-index lookups until backfilled (issue #168) or re-saved.

The Nest module uses the default DataSource unless you supply `dataSourceToken`.
The module creates the configured KMS provider and the TypeORM tenant key store.
Supply `keys` to use a separate tenant key service.
Reserve connections for key-store queries when application writes use the same pool.

## Backfill and verification

Use `subscriber.backfillEntity(entity, { batchSize })` and `subscriber.verifyBackfill(entity)` to encrypt legacy plaintext rows and re-encrypt rows that use older key versions.

```ts
import type { BackfillEntityOptions, BackfillEntityResult } from '@apso/field-encryption/nestjs';

const result: BackfillEntityResult = await subscriber.backfillEntity('Contact', { batchSize: 100 });
// result: { scanned: number, updated: number, batches: number }

const remaining: number = await subscriber.verifyBackfill('Contact');
```

Both `BackfillEntityOptions` and `BackfillEntityResult` are exported from `@apso/field-encryption/typeorm` and `@apso/field-encryption/nestjs`.

### Behavior

- `backfillEntity(entity, { batchSize })` scans raw rows in primary-key order using bounded keyset batches (`batchSize` must be a positive safe integer). It supports composite primary keys and mapped column names.
- Both `backfillEntity` and `verifyBackfill` include soft-deleted rows (`.withDeleted()`).
- Both methods read each tenant's current key versions directly from the store (`findCurrentDataKeyVersion` and `findCurrentIndexKeyVersion`) instead of the TTL cache. Rotations from other processes are visible immediately.
- `backfillEntity` runs all KMS and cryptographic calls for a batch before opening one database transaction for that batch's updates. Earlier batches stay committed if a later batch fails or stops. Re-run `backfillEntity` after an interruption or key rotation to finish remaining rows.
- Each `UPDATE` guards the primary key, raw tenant value, and previously read raw values (`IS NOT DISTINCT FROM`) so concurrent writes are not overwritten. A row whose concurrent write changed its value is skipped and not counted in `updated`.
- If only `<field>_bidx` is missing, malformed, or on an older index key version, `backfillEntity` decrypts the current envelope, refreshes only `<field>_bidx`, and keeps the stored envelope unchanged.
- `null` protected fields remain `null` and do not require keys.
- Temporary key `Buffer` values are zeroed after each batch.
- `backfillEntity` rejects an envelope whose tenant has no matching key version (`key version not found`), an envelope that fails authentication (`authentication failed`), or a malformed 5-part `v1:` string (`malformed envelope`). Error messages never include plaintext, ciphertext, blind indexes, keys, wrapped keys, tenant IDs, or raw Node crypto error text.
- `backfillEntity` creates a version 1 index key for an encrypted row with no stored index key only after `decryptValue` authenticates the envelope.
- `backfillEntity` leaves database errors from write transactions unchanged and rolls back that batch.

### Verification scope

- `verifyBackfill(entity)` is read-only. It scans in bounded batches (500 rows), never calls KMS, never creates keys, and never writes rows.
- It counts each row at most once, even when multiple protected fields on that row need backfill.
- `verifyBackfill(entity)` checks **format and key versions only**. A result of `0` does not prove cryptographic authenticity or blind-index accuracy for already-current rows.
- A non-zero count means at least one row still holds legacy plaintext, a malformed 5-part `v1:` envelope, an envelope at a non-current key version (or without a stored data key), or a configured blind index that is `null`, malformed, or at a non-current key version.

### Cutover steps before removing legacy plaintext storage

1. Stop all writers that store legacy plaintext values.
2. Pause key rotations for the target tenants.
3. Wait past `cacheTtlMs` (or restart all writer instances) so every instance cache holds the current key version.
4. Run `backfillEntity(entity, { batchSize })` for each configured entity until it finishes cleanly.
5. Run `verifyBackfill(entity)` for every configured entity and confirm it returns `0`.
6. Remove legacy plaintext storage only after every configured entity returns `0`, then resume key rotations.

> **Note:** Remember the two-version blind index lookup window for `blindIndexesFor`. After two rotations (`v1 -> v2 -> v3`), untouched `v1` rows stop matching blind-index searches until `backfillEntity` updates them.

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
