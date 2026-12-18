@issue-127
Feature: Read ESCAPE, carriage returns and national typed literals correctly in a check expression
  As a developer who writes a .apsorc schema with a "checks" list
  I want CHECK_UNKNOWN_COLUMN to report only the real unknown columns
  So that a valid check gets no false error and an unknown column gets an error

  @api @critical @positive
  Scenario: [127.1] Report no issue for the word ESCAPE when the escape operand is a column of the entity
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks" with these expressions:
      | expression                                       |
      | code LIKE 'a!%' ESCAPE esc                       |
      | code NOT ILIKE 'b#%' ESCAPE '#'                  |
      | code SIMILAR TO 'c!%' ESCAPE esc                 |
      | code LIKE lower('D!%') ESCAPE esc AND code <> '' |
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @negative
  Scenario: [127.2] Report the escape operand when it is a column the entity does not have
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_escape", "expression": "code LIKE 'a!%' ESCAPE ghost"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And that issue has field "ghost"

  @api @regression @edge-case
  Scenario: [127.3] Accept a column named escape in and out of a LIKE ... ESCAPE clause
    Given a schema with entity "Grant" with a text field "code" and a text field "escape"
    And entity "Grant" has "checks" with these expressions:
      | expression                                                      |
      | escape <> ''                                                    |
      | code LIKE 'a!%' ESCAPE escape                                   |
      | code LIKE escape IS TRUE                                        |
      | CASE WHEN code LIKE 'a%' THEN escape ELSE code END <> ''        |
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @negative
  Scenario: [127.4] Report the word escape as a column when no LIKE pattern comes before it
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_escape_col", "expression": "code LIKE 'a%' OR escape > 0"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And that issue has field "escape"

  @api @critical @negative
  Scenario: [127.5] Report an unknown column that follows a line comment ended by a carriage return
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_cr", "expression": "code <> '' -- note\rAND ghost > 0"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And that issue has field "ghost"

  @api @regression @edge-case
  Scenario: [127.6] Ignore an unknown name in a line comment ended by a line feed or by a carriage return and line feed
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks" with these expressions, written as JSON strings:
      | expression                                   |
      | "code <> '' -- ghost\nAND esc <> ''"         |
      | "code <> '' -- ghost\r\nAND esc <> ''"       |
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @critical @positive
  Scenario: [127.7] Ignore each word of the typed literal national character varying 'x'
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks" with these expressions:
      | expression                                  |
      | code <> national character varying 'x'      |
      | code <> national char varying 'x'           |
      | code <> national character 'x'              |
      | code <> character varying 'x' AND esc <> '' |
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @negative
  Scenario: [127.8] Report an unknown column that precedes the operator before a typed literal
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_national", "expression": "ghost = national character varying 'x'"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And that issue has field "ghost"

  @api @regression @negative
  Scenario: [127.9] Report the word escape as a column when it is the pattern or a CASE branch after LIKE
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_pattern", "expression": "code LIKE escape IS TRUE"}, {"name": "grant_case", "expression": "CASE WHEN code LIKE 'a%' THEN escape ELSE code END <> ''"}]
    When lintSchema runs on the schema
    Then exactly 2 issues have rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And their fields are "escape" and "escape", in that order
