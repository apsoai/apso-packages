@issue-111
Feature: A declared ManyToOne wins over an implied inverse with the same key
  As a developer generating an Apso service from a .apsorc schema
  I want lintSchema to know the foreign key a back reference creates, whatever order the relationships are declared in
  So that an index or unique on that column is accepted in either declaration order

  @api @critical @positive
  Scenario: [111.1] Accept an index on the back reference's foreign key when the pointer is declared first
    Given a schema with entities "Workspace" and "User"
    And relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    And entity "User" has "indexes": [{"fields": ["workspaceId"]}]
    When lintSchema runs on the schema
    Then no issue has rule "INDEX_UNKNOWN_FIELD"

  @api @regression @positive
  Scenario: [111.2] Accept an index on the back reference's foreign key when the back reference is declared first
    Given a schema with entities "Workspace" and "User"
    And relationships in this order: "User" ManyToOne "Workspace", then "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true
    And entity "User" has "indexes": [{"fields": ["workspaceId"]}]
    When lintSchema runs on the schema
    Then no issue has rule "INDEX_UNKNOWN_FIELD"

  @api @regression @positive
  Scenario: [111.3] Accept a unique on the back reference's foreign key when the pointer is declared first
    Given a schema with entities "Workspace" and "User"
    And relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    And entity "User" has a text field "email" and "uniques": [{"fields": ["workspaceId", "email"]}]
    When lintSchema runs on the schema
    Then no issue has rule "INDEX_UNKNOWN_FIELD"

  @api @critical @negative
  Scenario: [111.4] Report INDEX_UNKNOWN_FIELD for an index on a column no relationship creates
    Given a schema with entities "Workspace" and "User"
    And relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    And entity "User" has "indexes": [{"fields": ["ghostId"]}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "INDEX_UNKNOWN_FIELD" with entity "User"
    And that issue has severity "error" and field "ghostId"

  @api @regression @edge-case
  Scenario: [111.5] Report no field collision with the dropped implied inverse's property
    Given a schema with entities "Workspace" and "User"
    And entity "User" has a text field "workspaces"
    And relationships "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true and "User" ManyToOne "Workspace"
    When lintSchema runs on the schema with the pointer declared first
    Then no issue has rule "FIELD_RELATIONSHIP_COLLISION"
    When lintSchema runs on the schema with the back reference declared first
    Then no issue has rule "FIELD_RELATIONSHIP_COLLISION"

  @api @regression @edge-case
  Scenario: [111.6] Keep the lint result unchanged when the pointer sets bi_directional to false
    Given a schema with entities "Workspace" and "User"
    And relationships "Workspace" ManyToOne "User" with "to_name": "owner", "nullable": true and "bi_directional": false, and "User" ManyToOne "Workspace"
    And entity "User" has "indexes": [{"fields": ["workspaceId"]}]
    When lintSchema runs on the schema with the pointer declared first
    Then no issue has rule "INDEX_UNKNOWN_FIELD"
    And its issues, as a sorted list of rule, entity and field, equal those of the same schema with the back reference declared first

  @api @regression @positive
  Scenario: [111.7] Warn that the back reference's foreign key has no index when the pointer is declared first
    Given a schema with entities "Workspace" and "User" and no "indexes" or "uniques" on either
    And relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "FOREIGN_KEY_NOT_INDEXED" with entity "User"
    And its message contains "workspaceId"

  @api @regression @edge-case
  Scenario: [111.8] Report no relationship clash between the dropped inverse and another relationship's property
    Given a schema with entities "Workspace" and "User"
    And relationships "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, "User" ManyToOne "Workspace" and "User" ManyToMany "Workspace" with "to_name": "workspaces"
    When lintSchema runs on the schema with the pointer declared first
    Then no issue has rule "RELATIONSHIP_PROPERTY_CLASH"
    When lintSchema runs on the schema with the back reference declared first
    Then no issue has rule "RELATIONSHIP_PROPERTY_CLASH"

  @api @regression @negative
  Scenario: [111.9] Report a field that collides with the kept ManyToOne's relation property when the pointer is declared first
    Given a schema with entities "Workspace" and "User"
    And entity "User" has a text field "workspace"
    And relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "FIELD_RELATIONSHIP_COLLISION" with entity "User"
    And that issue has field "workspace"

  @api @regression @edge-case
  Scenario: [111.10] Accept indexes on both foreign keys when neither ManyToOne sets to_name
    Given a schema with entities "Workspace" and "User"
    And relationships in this order: "Workspace" ManyToOne "User" with "nullable": true, then "User" ManyToOne "Workspace"
    And entity "Workspace" has "indexes": [{"fields": ["userId"]}]
    And entity "User" has "indexes": [{"fields": ["workspaceId"]}]
    When lintSchema runs on the schema
    Then no issue has rule "INDEX_UNKNOWN_FIELD"

  @api @regression @positive
  Scenario: [111.11] Cover the pointer-first back reference in the codegen naming fixtures
    Given src/fixtures/codegen-naming-cases.json has a case with relationships "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace", entity "User" with "indexes": [{"fields": ["workspaceId"]}] and no error code
    When the "codegen naming cases" suite in src/schema-lint.spec.ts runs
    Then that case reports no errors
