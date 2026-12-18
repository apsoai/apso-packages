@issue-109
Feature: Lint rules for appendOnly entities
  As a developer who writes a .apsorc schema with append-only entities
  I want lintSchema to know that an appendOnly entity has no updated_at
  So that the linter stops asking for updated_at and warns when an appendOnly entity has one

  @api @smoke @positive
  Scenario: [109.1] Lint an appendOnly entity that has created_at and no updated_at without a MISSING_TIMESTAMPS warning
    Given a schema with entity "AuditEvent" with "appendOnly": true, "created_at": true and no "updated_at"
    And entity "AuditEvent" has a text field "action"
    When lintSchema runs on the schema
    Then no issue has rule "MISSING_TIMESTAMPS"
    And no issue has rule "APPEND_ONLY_UPDATED_AT"

  @api @critical @negative
  Scenario: [109.2] Warn when an entity sets both appendOnly and updated_at
    Given a schema with entity "AuditEvent" with "appendOnly": true, "created_at": true and "updated_at": true
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "APPEND_ONLY_UPDATED_AT" with entity "AuditEvent"
    And that issue has severity "warning"
    And that issue has no field
    And its message contains "AuditEvent", "appendOnly" and "updated_at"
    And its message tells the user to remove "updated_at"
    And no issue has rule "MISSING_TIMESTAMPS"

  @api @regression @negative
  Scenario: [109.3] Warn when an appendOnly entity has a field named updated_at
    Given a schema with entity "AuditEvent" with "appendOnly": true and "created_at": true and no "updated_at"
    And entity "AuditEvent" has a timestamptz field "updated_at"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "APPEND_ONLY_UPDATED_AT" with entity "AuditEvent"
    And that issue has severity "warning" and field "updated_at"
    And its message tells the user to remove the "updated_at" field

  @api @regression @negative
  Scenario: [109.4] Keep the MISSING_TIMESTAMPS warning for an appendOnly entity without created_at
    Given a schema with entity "AuditEvent" with "appendOnly": true and no "created_at" or "updated_at"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "MISSING_TIMESTAMPS" with entity "AuditEvent"
    And its message contains "created_at"
    And its message does not contain "updated_at"

  @api @regression @edge-case
  Scenario: [109.5] Keep the MISSING_TIMESTAMPS warning for an entity with appendOnly set to false
    Given a schema with entity "AuditEvent" with "appendOnly": false, "created_at": true and no "updated_at"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "MISSING_TIMESTAMPS" with entity "AuditEvent"
    And its message contains "updated_at"
    And no issue has rule "APPEND_ONLY_UPDATED_AT"

  @api @regression @edge-case
  Scenario: [109.6] Report one warning when an appendOnly entity has both the updated_at flag and the updated_at field
    Given a schema with entity "AuditEvent" with "appendOnly": true, "created_at": true and "updated_at": true
    And entity "AuditEvent" has a timestamptz field "updated_at"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "APPEND_ONLY_UPDATED_AT" with entity "AuditEvent"
    And that issue has field "updated_at"
    And its message tells the user to remove both "updated_at": true and the "updated_at" field

  @api @regression @edge-case
  Scenario: [109.7] Offer no automatic fix for the new rule
    Given a schema with entity "AuditEvent" with "appendOnly": true, "created_at": true and "updated_at": true
    And entity "AuditEvent" has a timestamptz field "updated_at"
    When lintSchema runs on the schema
    Then the "APPEND_ONLY_UPDATED_AT" issue has fixable false
    When fixSchema runs on the schema
    Then the fixed schema still has "updated_at": true on entity "AuditEvent"
    And the fixed schema still has the field "updated_at" on entity "AuditEvent"
    And no applied issue has rule "APPEND_ONLY_UPDATED_AT"

  @api @regression @edge-case
  Scenario: [109.8] Treat appendOnly set to the string "true" as not appendOnly
    Given a schema with entity "AuditEvent" with "appendOnly": "true", "created_at": true and "updated_at": true
    And a second schema with entity "AuditEvent" with "appendOnly": "true", "created_at": true and no "updated_at"
    When lintSchema runs on each schema
    Then no issue in the first schema has rule "APPEND_ONLY_UPDATED_AT"
    And exactly 1 issue in the second schema has rule "MISSING_TIMESTAMPS" with entity "AuditEvent"

  @api @regression @positive
  Scenario: [109.9] Accept an appendOnly entity with "updated_at": false and a created_at field
    Given a schema with entity "AuditEvent" with "appendOnly": true and "updated_at": false and no "created_at" flag
    And entity "AuditEvent" has a timestamptz field "created_at"
    When lintSchema runs on the schema
    Then no issue has rule "MISSING_TIMESTAMPS"
    And no issue has rule "APPEND_ONLY_UPDATED_AT"
