@issue-132
Feature: Read a column named escape correctly after a compound LIKE pattern in a check expression
  As a developer who writes a .apsorc schema with a "checks" list
  I want CHECK_UNKNOWN_COLUMN to read a column named escape as a column in a compound LIKE pattern
  So that an unknown column named escape gets an error and a valid ESCAPE clause gets no error

  @api @critical @negative
  Scenario: [132.1] Report a column named escape that follows a LIKE pattern joined by || when IS follows it
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_concat_is", "expression": "code LIKE 'a' || escape IS TRUE"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And that issue has field "escape"

  @api @critical @negative
  Scenario: [132.2] Report the word escape as a column when AND, OR, THEN or AS follows it
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_and", "expression": "code LIKE 'a' || escape AND esc <> ''"}, {"name": "grant_or", "expression": "code LIKE 'a' || escape OR esc <> ''"}, {"name": "grant_then", "expression": "CASE WHEN code LIKE 'a' || escape THEN 1 ELSE 0 END = 1"}, {"name": "grant_as", "expression": "CAST(code LIKE 'a' || escape AS boolean)"}]
    When lintSchema runs on the schema
    Then exactly 4 issues have rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And their fields are "escape", "escape", "escape" and "escape", in that order

  @api @regression @edge-case
  Scenario: [132.3] Report the word escape as a column when a binary operator comes directly before it
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_collate", "expression": "code LIKE 'a' || escape COLLATE \"C\""}, {"name": "grant_double", "expression": "code LIKE 'a!%' || escape ESCAPE esc"}]
    When lintSchema runs on the schema
    Then exactly 2 issues have rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And their fields are "escape" and "escape", in that order

  @api @critical @positive
  Scenario: [132.4] Report no issue for a column named escape that the entity has in a compound LIKE pattern
    Given a schema with entity "Grant" with a text field "code" and a text field "escape"
    And entity "Grant" has "checks" with these expressions:
      | expression                                   |
      | code LIKE 'a' \|\| escape IS TRUE              |
      | code LIKE 'a' \|\| escape AND code <> ''       |
      | code LIKE 'a!%' \|\| escape ESCAPE '!'         |
      | code LIKE 'a' \|\| 'b!%' ESCAPE escape         |
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @positive
  Scenario: [132.5] Skip the word ESCAPE when a compound || pattern comes before it and an operand follows
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks" with these expressions:
      | expression                                                       |
      | code LIKE 'a' \|\| 'b!%' ESCAPE '!'                                |
      | code LIKE 'a' \|\| esc ESCAPE '!'                                  |
      | code LIKE lower(code) \|\| 'x' ESCAPE esc                          |
      | code LIKE 'a!%' ESCAPE CASE WHEN esc <> '' THEN esc ELSE '!' END |
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @negative
  Scenario: [132.6] Report the escape operand after a compound || pattern when it is a column the entity does not have
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_concat_escape", "expression": "code LIKE 'a' || 'b!%' ESCAPE ghost"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And that issue has field "ghost"

  @api @critical @edge-case
  Scenario: [132.7] Return a column named escape once and skip the ESCAPE keyword that follows it
    When checkExpressionColumns runs on "code LIKE 'a!%' || escape ESCAPE esc" with the keywords "like" and "is"
    Then the resolved names are "code", "escape" and "esc", in that order

  @api @regression @positive
  Scenario: [132.8] Skip the word ESCAPE when the pattern ends with an array subscript or a CASE expression
    Given a schema with entity "Grant" with a text field "code", a text field "esc" and a text field "patterns"
    And entity "Grant" has "checks" with these expressions:
      | expression                                                              |
      | code LIKE 'a' \|\| patterns[1] ESCAPE esc                                 |
      | code LIKE CASE WHEN esc <> '' THEN 'a!%' ELSE 'b!%' END ESCAPE '!'      |
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @negative
  Scenario: [132.9] Report an escape operand named escape after a compound || pattern when the entity does not have it
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_escape_operand", "expression": "code LIKE 'a' || 'b!%' ESCAPE escape"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And that issue has field "escape"
