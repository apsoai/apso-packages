@issue-167
Feature: Tenant key rotation and lookups across index key versions in @apso/field-encryption
  As a developer who stores PII or PHI in an Apso service
  I want to rotate one tenant's data and index keys and search across the current and previous index key versions
  So that new writes use fresh keys while existing rows stay readable and recent rows stay searchable during one rotation

  @api @smoke @positive
  Scenario: [167.1] Write an encrypted field with the new key version after rotation
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has saved a Note "before" with privateText "first value" under key version 1
    When rotateTenantKey runs for tenant "tenant-a"
    Then the result has dataKeyVersion 2 and indexKeyVersion 2
    When tenant "tenant-a" saves a Note "after" with privateText "second value"
    Then the stored privateText of Note "after" starts with "v1:2:"
    And the stored privateText_bidx of Note "after" starts with "b1:2:"
    And loading Note "after" returns privateText "second value"

  @api @critical @positive
  Scenario: [167.2] Read an encrypted field written before rotation
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has saved a Note "legacy-v1" with privateText "before rotation" under key version 1
    When rotateTenantKey runs for tenant "tenant-a"
    And tenant "tenant-a" saves a Note "after-v2" with privateText "after rotation"
    Then loading Note "legacy-v1" returns privateText "before rotation"
    And the stored privateText of Note "legacy-v1" still starts with "v1:1:"
    And loading Note "after-v2" returns privateText "after rotation"

  @api @critical @positive
  Scenario: [167.3] Keep another tenant on its current key version after rotation
    Given a TenantKeyService with cacheTtlMs 60000 and a LocalDevKmsProvider
    And tenant "tenant-a" and tenant "tenant-b" each have version 1 data and index keys
    When rotateTenantKey runs for tenant "tenant-a"
    Then the result has dataKeyVersion 2 and indexKeyVersion 2
    And getCurrentDataKey for tenant "tenant-a" returns key version 2
    And getCurrentIndexKey for tenant "tenant-a" returns key version 2
    And getCurrentDataKey for tenant "tenant-b" returns key version 1
    And getCurrentIndexKey for tenant "tenant-b" returns key version 1
    And the store has 1 "data" row and 1 "index" row for tenant "tenant-b", each with key version 1
    And the tenant "tenant-b" keys equal the keys returned before rotation

  @api @regression @edge-case
  Scenario: [167.4] Find matching rows under the current and previous index key versions
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has saved a Note "v1-row" with privateText "shared text" under key version 1
    When rotateTenantKey runs for tenant "tenant-a"
    And tenant "tenant-a" saves a Note "v2-row" with privateText "shared text"
    And blindIndexesFor runs for tenant "tenant-a", entity "Note", field "privateText" and value "shared text"
    Then the result has 2 blind indexes starting with "b1:2:" and "b1:1:"
    And finding Note rows for tenant "tenant-a" with privateText_bidx in that result returns "v1-row" and "v2-row"
    When rotateTenantKey runs again for tenant "tenant-a"
    And tenant "tenant-a" saves a Note "v3-row" with privateText "shared text"
    And blindIndexesFor runs for tenant "tenant-a", entity "Note", field "privateText" and value "shared text"
    Then the result has 2 blind indexes starting with "b1:3:" and "b1:2:"
    And finding Note rows for tenant "tenant-a" with privateText_bidx in that result returns "v2-row" and "v3-row"

  @api @critical @negative
  Scenario: [167.5] Reject rotation when the KMS cannot wrap the new key
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And tenant "tenant-a" has version 1 data and index keys
    And the KMS spy rejects wrapKey call 1 with a FieldEncryptionError "wrap failed"
    When rotateTenantKey runs for tenant "tenant-a"
    Then it throws a FieldEncryptionError containing "wrap failed"
    And the store has 1 "data" row and 1 "index" row for tenant "tenant-a", each with key version 1
    And getCurrentDataKey for tenant "tenant-a" returns key version 1
    And getCurrentIndexKey for tenant "tenant-a" returns key version 1
    Given the KMS spy rejects wrapKey call 2 with a FieldEncryptionError "wrap failed"
    When rotateTenantKey runs for tenant "tenant-a"
    Then it throws a FieldEncryptionError containing "wrap failed"
    And the store has 1 "data" row and 1 "index" row for tenant "tenant-a", each with key version 1
    And getCurrentDataKey for tenant "tenant-a" returns key version 1
    And getCurrentIndexKey for tenant "tenant-a" returns key version 1
    When rotateTenantKey runs again for tenant "tenant-a" without KMS failure
    Then the result has dataKeyVersion 2 and indexKeyVersion 2

  @api @critical @security
  Scenario: [167.6] Reject an old key version requested through a different tenant
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And the store has "data" and "index" rows for tenant "tenant-a" with key versions 1 and 2
    And the store has only version 2 "data" and "index" rows for tenant "tenant-b"
    And getDataKey and getIndexKey ran for tenant "tenant-a" and key version 1
    When getDataKey runs for tenant "tenant-b" and key version 1
    Then it throws a FieldEncryptionError containing "key version not found"
    When getIndexKey runs for tenant "tenant-b" and key version 1
    Then it throws a FieldEncryptionError containing "key version not found"
    And the KMS spy has 0 unwrapKey calls for tenant "tenant-b"
    Given tenant "tenant-c" has its own version 1 data key different from tenant "tenant-a"
    And envelope "E" is the result of encryptValue on "secret value" with tenant "tenant-a" key version 1
    When decryptValue runs on envelope "E" with getDataKey for tenant "tenant-c" and key version 1
    Then it throws a FieldEncryptionError containing "authentication failed"
    And the error message does not contain "secret value"

  @api @regression @edge-case
  Scenario: [167.7] Create version 1 keys when rotating a tenant with no existing keys
    Given a TenantKeyService with a LocalDevKmsProvider and an empty in-memory TenantKeyStore
    When rotateTenantKey runs for tenant "new-tenant"
    Then the result has dataKeyVersion 1 and indexKeyVersion 1
    And the store has 1 "data" row and 1 "index" row for tenant "new-tenant", each with key version 1
    And getCurrentDataKey for tenant "new-tenant" returns key version 1
    And getCurrentIndexKey for tenant "new-tenant" returns key version 1

  @api @critical @negative
  Scenario: [167.8] Leave both key versions unchanged when storing a rotated pair fails
    Given a TypeOrmTenantKeyStore on a Postgres DataSource where the second insert in a pair fails
    And tenant "tenant-a" has version 1 data and index keys
    When rotateTenantKey runs for tenant "tenant-a"
    Then the promise rejects with the database error unchanged
    And the store has 1 "data" row and 1 "index" row for tenant "tenant-a", each with key version 1
    And getCurrentDataKey for tenant "tenant-a" returns key version 1
    And getCurrentIndexKey for tenant "tenant-a" returns key version 1

  @api @regression @edge-case
  Scenario: [167.9] Keep version 2 consistent when two rotations conflict on the same tenant
    Given a TenantKeyService with a LocalDevKmsProvider and an in-memory TenantKeyStore
    And tenant "tenant-a" has version 1 data and index keys
    When both calls observe version 1 and rotateTenantKey runs 2 times at the same time for tenant "tenant-a"
    Then both results have dataKeyVersion 2 and indexKeyVersion 2
    And the store has "data" rows for tenant "tenant-a" with key versions 1 and 2
    And the store has "index" rows for tenant "tenant-a" with key versions 1 and 2
    And getCurrentDataKey for tenant "tenant-a" returns the stored version 2 data key
    And getCurrentIndexKey for tenant "tenant-a" returns the stored version 2 index key
    Given a concurrent first-use index key insert makes an incomplete conflict on version 1
    When rotateTenantKey runs for tenant "tenant-d"
    Then it retries once and resolves with dataKeyVersion 1 and indexKeyVersion 2

  @api @regression @negative
  Scenario: [167.10] Reject rotation for an invalid tenant id and lookup for a field without a blind index
    Given a TenantKeyService with a LocalDevKmsProvider and an empty in-memory TenantKeyStore
    When rotateTenantKey runs for tenant "" or for a tenant id that is not a string
    Then each call throws a FieldEncryptionError containing "tenant id must be a non-empty string"
    When getLookupIndexKeys runs for tenant "" or for a tenant id that is not a string
    Then each call throws a FieldEncryptionError containing "tenant id must be a non-empty string"
    Given a FieldEncryptionSubscriber for Note where "title" has no blind index
    When blindIndexesFor runs for tenant "tenant-a", entity "Note", field "title" and value "hello"
    Then it throws a FieldEncryptionError containing "The field has no configured blind index"
    When blindIndexesFor runs for tenant "tenant-a", entity "Note", field "privateText" and a non-string value
    Then it throws a FieldEncryptionError containing "value must be a string"

  @api @regression @edge-case
  Scenario: [167.11] Keep the rotated current key version when a paused earlier load finishes after TTL expiry
    Given a TenantKeyService with cacheTtlMs 60000 and a controlled store spy
    And tenant "tenant-a" has version 1 data and index keys
    When a getCurrentDataKey load for tenant "tenant-a" pauses after reading version 1
    And rotateTenantKey completes for tenant "tenant-a" with dataKeyVersion 2 and indexKeyVersion 2
    And the clock advances 60000 ms so the version 2 cache entry expires
    And the paused version 1 load resumes and resolves
    Then the next getCurrentDataKey call for tenant "tenant-a" returns key version 2

  @api @regression @edge-case
  Scenario: [167.12] Find the nearest lower index key version when versions have a gap
    Given a TenantKeyService with a LocalDevKmsProvider and an in-memory TenantKeyStore
    And the store has "index" rows for tenant "tenant-a" with key versions 1 and 3 only
    When getLookupIndexKeys runs for tenant "tenant-a"
    Then it returns keys with versions 3 and 1 in that order
    Given the store has only an "index" row for tenant "tenant-b" with key version 2
    When getLookupIndexKeys runs for tenant "tenant-b"
    Then it returns 1 key with version 2

  @api @regression @negative
  Scenario: [167.13] Reject rotation and lookup when a custom store lacks required optional methods
    Given a TenantKeyService with a LocalDevKmsProvider and a KMS spy
    And the store implements only findLatest, findVersion and insert
    When rotateTenantKey runs for tenant "tenant-a"
    Then it throws a FieldEncryptionError containing "tenant key store does not support atomic rotation"
    And the KMS spy has 0 wrapKey calls
    When getLookupIndexKeys runs for tenant "tenant-a"
    Then it throws a FieldEncryptionError containing "tenant key store does not support previous key lookup"
