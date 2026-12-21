@issue-102
Feature: Per-tenant key store with a TTL cache in @apso/field-encryption
  As a developer who stores PII or PHI in an Apso service
  I want a service that gives the current and older data keys and index keys of a tenant
  So that each tenant has its own keys and the service does not call the KMS on each read

  @api @smoke @positive
  Scenario: [102.1] Create and store a wrapped data key on the first use of a tenant
    Given a TenantKeyService with a LocalDevKmsProvider and an empty in-memory TenantKeyStore
    When getCurrentDataKey runs for tenant "tenantA"
    Then the result has key version 1 and a 32-byte key
    And the store has 1 "data" row for tenant "tenantA" with key version 1
    And the wrapped key in that row does not contain the base64 or base64url of the returned key
    And LocalDevKmsProvider unwraps the wrapped key in that row to a Buffer equal to the returned key

  @api @regression @positive
  Scenario: [102.2] Create the index key apart from the data key
    Given a TenantKeyService with a LocalDevKmsProvider and an empty in-memory TenantKeyStore
    When getCurrentDataKey runs for tenant "tenantA"
    And getCurrentIndexKey runs for tenant "tenantA"
    Then the store has 1 "data" row and 1 "index" row for tenant "tenantA", each with key version 1
    And the index key is different from the data key

  @api @critical @positive
  Scenario: [102.3] Serve a second request for the same tenant from the cache without calling the KMS
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And getCurrentDataKey ran 1 time for tenant "tenantA"
    When getCurrentDataKey runs again for tenant "tenantA" 59999 ms later
    Then the result is equal to the first result
    And the KMS spy has 1 wrapKey call and 0 unwrapKey calls

  @api @regression @edge-case
  Scenario: [102.4] Call the KMS again after the cache TTL has passed
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And getCurrentDataKey ran 1 time for tenant "tenantA"
    When getCurrentDataKey runs again for tenant "tenantA" 60000 ms later
    Then the KMS spy has 1 unwrapKey call
    And the result is equal to the first result

  @api @critical @positive
  Scenario: [102.5] Fetch an older key version so that old ciphertext still decrypts
    Given the store has "data" rows for tenant "tenantA" with key versions 1 and 2
    And envelope "E" is the result of encryptValue on "123-45-6789" with the key of version 1
    When getCurrentDataKey runs for tenant "tenantA"
    Then the result has key version 2
    When getDataKey runs for tenant "tenantA" and key version 1
    And decryptValue runs on envelope "E" with that key
    Then the result is "123-45-6789"

  @api @critical @security
  Scenario: [102.6] Return different keys for two different tenants
    Given a TenantKeyService with a LocalDevKmsProvider and an empty in-memory TenantKeyStore
    When getCurrentDataKey runs for tenant "tenantA" and for tenant "tenantB"
    Then the 2 keys are different
    And envelope "E" is the result of encryptValue on "123-45-6789" with the key of tenant "tenantA"
    And decryptValue on envelope "E" with the key of tenant "tenantB" throws a FieldEncryptionError containing "authentication failed"

  @api @critical @negative
  Scenario: [102.7] Fail when the requested key version does not exist for the tenant
    Given the store has 1 "data" row for tenant "tenantA" with key version 1
    When getDataKey runs for tenant "tenantA" and key version 2
    Then it throws a FieldEncryptionError containing "key version not found"
    And the KMS spy has 0 unwrapKey calls
    When getDataKey runs for tenant "tenantA" and key version 0
    Then it throws a FieldEncryptionError containing "key version must be a positive integer"

  @api @critical @negative
  Scenario: [102.8] Fail without caching when the KMS cannot unwrap the key
    Given the store has 1 "data" row for tenant "tenantA" with key version 1
    And the KMS spy rejects the next unwrapKey call with a FieldEncryptionError "authentication failed"
    When getCurrentDataKey runs for tenant "tenantA"
    Then it throws a FieldEncryptionError containing "authentication failed"
    When getCurrentDataKey runs again for tenant "tenantA"
    Then the KMS spy has 2 unwrapKey calls
    And the result has key version 1

  @api @regression @edge-case
  Scenario: [102.9] Create one key when 2 first-use requests for a tenant run at the same time
    Given a TenantKeyService with a KMS spy and an empty in-memory TenantKeyStore
    When getCurrentDataKey runs 2 times at the same time for tenant "tenantA"
    Then the 2 results are equal
    And the store has 1 "data" row for tenant "tenantA"
    And the KMS spy has 1 wrapKey call
    Given the cache is empty and the store has 1 "data" row for tenant "tenantB"
    When getCurrentDataKey runs 2 times at the same time for tenant "tenantB"
    Then the KMS spy has 1 unwrapKey call for tenant "tenantB"
    Given the store reports a conflict on insert because another process inserted key version 1
    When getCurrentDataKey runs for a new tenant "tenantC"
    Then the result is the key that the other process stored for tenant "tenantC"
    Given the store reports a conflict on insert and findVersion then returns nothing
    When getCurrentDataKey runs for a new tenant "tenantD"
    Then it throws a FieldEncryptionError containing "key version not found"

  @api @critical @security
  Scenario: [102.10] Never write an unwrapped key to the store or to a log
    Given console.log, console.info, console.warn, console.error and console.debug are spies
    When getCurrentDataKey and getCurrentIndexKey run for tenant "tenantA"
    Then no stored row contains the base64, base64url or hex of either returned key
    And no console spy has a call
    And the messages of the FieldEncryptionErrors from [102.7] and [102.8] do not contain the base64 of a key

  @api @regression @positive
  Scenario: [102.11] Define the 2 TypeORM entities with a unique tenant id and key version
    Given the TypeORM metadata of OrganizationDataKey and OrganizationIndexKey
    Then their table names are "organization_data_keys" and "organization_index_keys"
    And each has the columns "id", "tenant_id", "key_version", "wrapped_key" and "created_at"
    And each has a unique index on "tenant_id" and "key_version"
    And the unique indexes are named "UQ_organization_data_keys_tenant_version" and "UQ_organization_index_keys_tenant_version"
    Given a TypeOrmTenantKeyStore on a fake DataSource
    When findLatest runs for kind "index" and tenant "tenantA"
    Then it queries the OrganizationIndexKey repository with where tenantId "tenantA" and order keyVersion "DESC"
    When findVersion runs for kind "data", tenant "tenantA" and key version 2
    Then it queries the OrganizationDataKey repository with where tenantId "tenantA" and keyVersion 2
    When insert gets a driver error with code "23505" and constraint "UQ_organization_data_keys_tenant_version"
    Then it returns "conflict"
    When insert gets a driver error with code "23505" and a different constraint
    Then it rethrows that error

  @api @regression @positive
  Scenario: [102.12] Load the package root without typeorm and document the tables
    Given the module "typeorm" cannot load
    When the test requires src/index.ts
    Then it exports TenantKeyService, encryptValue, decryptValue, blindIndex and FieldEncryptionError
    And typescript/packages/field-encryption/package.json lists "typeorm" as an optional peer dependency
    And its "exports" has "./typeorm" and its "typesVersions" maps "typeorm" to "dist/typeorm/index.d.ts"
    And README.md has the columns of "organization_data_keys" and "organization_index_keys" and says the consuming service owns the migration

  @api @regression @negative
  Scenario: [102.13] Reject a bad tenant id, a bad cache TTL and an unwrapped key of the wrong length
    When getCurrentDataKey runs for tenant "" or for a tenant id that is not a string
    Then each call throws a FieldEncryptionError containing "tenant id must be a non-empty string"
    When a TenantKeyService is constructed with cacheTtlMs -1, 1.5 or NaN
    Then each call throws a FieldEncryptionError containing "cache TTL must be a non-negative integer"
    Given the KMS spy unwraps the stored "index" key of tenant "tenantA" to 16 bytes
    When getIndexKey runs for tenant "tenantA" and key version 1
    Then it throws a FieldEncryptionError containing "index key must be 32 bytes"
    And the next getIndexKey call for tenant "tenantA" and key version 1 calls unwrapKey again

  @api @regression @edge-case
  Scenario: [102.14] Call the KMS on each read when cacheTtlMs is 0
    Given a TenantKeyService with cacheTtlMs 0 and a KMS spy
    And the store has 1 "data" row and 1 "index" row for tenant "tenantA" with key version 1
    When getCurrentDataKey runs 2 times one after the other for tenant "tenantA"
    Then the KMS spy has 2 unwrapKey calls
    When getIndexKey runs for tenant "tenantA" and key version 1
    Then the result is a 32-byte Buffer
