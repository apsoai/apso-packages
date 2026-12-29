@issue-159
Feature: Reuse cached and in-flight version keys in TenantKeyService.loadCurrent
  As a developer who uses @apso/field-encryption
  I want TenantKeyService.loadCurrent to use the version cache and pendingKeys
  So that concurrent or repeated current-key and version-key requests do not cause duplicate KMS unwrapKey calls

  @api @smoke @positive
  Scenario: [159.1] Reuse a cached key version in loadCurrent
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And the store has 1 "data" row for tenant "tenantA" with key version 1
    And getDataKey runs for tenant "tenantA" and key version 1
    When getCurrentDataKey runs for tenant "tenantA" 59999 ms later
    Then the result has key version 1
    And the result equals the key from getDataKey and is a separate Buffer copy
    And the KMS spy has 1 unwrapKey call
    When getCurrentDataKey runs again for tenant "tenantA" 1 ms later
    Then the KMS spy has 2 unwrapKey calls
    When getDataKey runs for tenant "tenantA" and key version 1 60000 ms later
    And getCurrentDataKey runs for tenant "tenantA" 59999 ms later
    Then the result has key version 1
    And the KMS spy has 3 unwrapKey calls
    When getCurrentDataKey runs again for tenant "tenantA" 1 ms later
    Then the KMS spy has 4 unwrapKey calls

  @api @critical @positive
  Scenario: [159.2] Coalesce loadCurrent onto an in-flight explicit version load
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And the store has 1 "data" row for tenant "tenantA" with key version 1
    When getDataKey starts for tenant "tenantA" and key version 1 and pauses in unwrapKey
    And getCurrentDataKey starts for tenant "tenantA" while that unwrapKey call is in flight
    And the paused unwrapKey call resolves
    Then the getCurrentDataKey result has key version 1
    And both results equal each other and are separate Buffer copies
    And the KMS spy has 1 unwrapKey call
    When getCurrentDataKey runs again for tenant "tenantA"
    Then the KMS spy has 1 unwrapKey call

  @api @critical @positive
  Scenario: [159.3] Coalesce an explicit version request onto an in-flight loadCurrent unwrap
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And the store has 1 "data" row for tenant "tenantA" with key version 1
    When getCurrentDataKey starts for tenant "tenantA" and pauses in unwrapKey
    And getDataKey starts for tenant "tenantA" and key version 1 while that unwrapKey call is in flight
    And the paused unwrapKey call resolves
    Then the getCurrentDataKey result has key version 1
    And both results equal each other and are separate Buffer copies
    And the KMS spy has 1 unwrapKey call
    When getDataKey runs again for tenant "tenantA" and key version 1
    Then the KMS spy has 1 unwrapKey call

  @api @critical @negative
  Scenario: [159.4] Reject both callers and skip the cache when a shared KMS unwrap fails
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And the store has 1 "data" row for tenant "tenantA" with key version 1
    When getCurrentDataKey starts for tenant "tenantA" and pauses in unwrapKey
    And getDataKey starts for tenant "tenantA" and key version 1 while that unwrapKey call is in flight
    And the paused unwrapKey call rejects with a FieldEncryptionError "authentication failed"
    Then both callers reject with the same FieldEncryptionError instance containing "authentication failed"
    And the KMS spy has 1 unwrapKey call
    When getDataKey starts for tenant "tenantA" and key version 1 and pauses in unwrapKey
    And getCurrentDataKey starts for tenant "tenantA" while that unwrapKey call is in flight
    And the paused unwrapKey call rejects with a FieldEncryptionError "authentication failed"
    Then both callers reject with the same FieldEncryptionError instance containing "authentication failed"
    And the KMS spy has 2 unwrapKey calls
    When getCurrentDataKey starts for tenant "tenantA" and pauses in unwrapKey
    And getDataKey starts for tenant "tenantA" and key version 1 while that unwrapKey call is in flight
    And the paused unwrapKey call resolves to 16 bytes
    Then both callers reject with the same FieldEncryptionError instance containing "data key must be 32 bytes"
    And the KMS spy has 3 unwrapKey calls
    When getCurrentDataKey runs again for tenant "tenantA"
    Then the KMS spy has 4 unwrapKey calls
    And the result has key version 1

  @api @regression @edge-case
  Scenario: [159.5] Call the KMS on sequential loadCurrent when cacheTtlMs is zero
    Given a TenantKeyService with cacheTtlMs 0 and a KMS spy
    And the store has 1 "data" row for tenant "tenantA" with key version 1
    When getCurrentDataKey runs 2 times one after the other for tenant "tenantA"
    Then both results have key version 1 and equal keys
    And the KMS spy has 2 unwrapKey calls
    When getDataKey runs for tenant "tenantA" and key version 1
    And getCurrentDataKey runs again for tenant "tenantA"
    Then the KMS spy has 4 unwrapKey calls

  @api @regression @edge-case
  Scenario: [159.6] Reuse a cached or in-flight version 1 key after an insert conflict
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And the store reports a conflict on insert because another process inserted key version 1 for tenant "tenantA"
    And getCurrentDataKey pauses before findVersion after the insert conflict for tenant "tenantA"
    When getDataKey runs for tenant "tenantA" and key version 1
    And the paused getCurrentDataKey resumes
    Then the result has key version 1 and equals the key from getDataKey
    And the KMS spy has 1 unwrapKey call for tenant "tenantA"
    Given the store reports a conflict on insert because another process inserted key version 1 for tenant "tenantB"
    And getCurrentDataKey pauses before findVersion after the insert conflict for tenant "tenantB"
    When getDataKey starts for tenant "tenantB" and key version 1 and pauses in unwrapKey
    And the paused getCurrentDataKey resumes to findVersion while that unwrapKey call is in flight
    And the paused unwrapKey call resolves
    Then the result has key version 1 and equals the key from getDataKey
    And the KMS spy has 1 unwrapKey call for tenant "tenantB"

  @api @critical @security
  Scenario: [159.7] Isolate cached and pending keys across tenants and key kinds
    Given a TenantKeyService with cacheTtlMs 60000 and a KMS spy
    And the store has "data" rows for tenant "tenantA" with key versions 1 and 2 and 1 "index" row with key version 1
    And the store has 1 "data" row and 1 "index" row for tenant "tenantB" with key version 1
    And the store has "data" rows for tenant "tenantC" with key versions 1 and 2
    And all seeded keys are different
    When getDataKey starts for tenant "tenantA" and key version 1 and pauses in unwrapKey
    And getCurrentDataKey runs for tenant "tenantA" before the version 1 unwrapKey call resolves
    Then the tenant "tenantA" current result has key version 2 and equals the stored "data" key version 2 of tenant "tenantA"
    When getCurrentDataKey runs for tenant "tenantB" before the "tenantA" version 1 unwrapKey call resolves
    Then the tenant "tenantB" result equals the stored "data" key of tenant "tenantB"
    When getCurrentIndexKey runs for tenant "tenantA" before the "tenantA" version 1 unwrapKey call resolves
    Then the tenant "tenantA" index result equals the stored "index" key of tenant "tenantA"
    When the paused "tenantA" data version 1 unwrapKey call resolves
    Then the getDataKey result equals the stored "data" key version 1 of tenant "tenantA"
    When getCurrentIndexKey runs for tenant "tenantB"
    Then the tenant "tenantB" index result equals the stored "index" key of tenant "tenantB"
    When getDataKey runs for tenant "tenantC" and key version 1
    And getCurrentDataKey runs for tenant "tenantC"
    Then the tenant "tenantC" current result has key version 2 and equals the stored "data" key version 2 of tenant "tenantC"
    And the KMS spy has 7 unwrapKey calls

  @api @regression @edge-case
  Scenario: [159.8] Keep the newer current key version when a stale loadCurrent reuses an older cached key
    Given a TenantKeyService with cacheTtlMs 60000 and a controlled store spy
    And tenant "tenantA" has version 1 data and index keys
    When a getCurrentDataKey load for tenant "tenantA" pauses after reading version 1
    And rotateTenantKey completes for tenant "tenantA" with dataKeyVersion 2 and indexKeyVersion 2
    And the clock advances 60000 ms so the version 2 cache entry expires
    And getDataKey runs for tenant "tenantA" and key version 1
    And the paused version 1 load resumes and resolves
    Then the paused load returns key version 1
    And the KMS spy has 1 unwrapKey call for version 1
    And the next getCurrentDataKey call for tenant "tenantA" returns key version 2
