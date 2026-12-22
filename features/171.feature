@issue-171
Feature: Check TypeScript import-equals references to the removed matrix
  As an apso-packages maintainer
  I want the matrix check to read external import-equals references
  So that the removed matrix cannot return through this syntax

  @api @regression @positive
  Scenario: [171.1] Accept an external import-equals reference to a remaining module
    Given a temporary crud-parity fixture with "test/example.spec.ts"
    And that file contains "import matrix = require('../src/postgrest-matrix');"
    When the matrix import check scans the fixture
    Then the check exits with status 0
    And stderr is empty

  @api @critical @negative
  Scenario: [171.2] Reject an external import-equals reference to the removed matrix
    Given a temporary crud-parity fixture with "test/example.spec.ts"
    And that file contains "import matrix = require('../src/matrix');"
    When the matrix import check scans the fixture
    Then the check exits with status 1
    And trimmed stderr is "test/example.spec.ts: ../src/matrix"

  @api @regression @edge-case
  Scenario: [171.3] Accept an internal import-equals alias
    Given a temporary crud-parity fixture with "src/example.ts"
    And that file contains "namespace Local { export const value = 1; } import value = Local.value;"
    When the matrix import check scans the fixture
    Then the check exits with status 0
    And stderr is empty

  @api @regression @negative
  Scenario: [171.4] Reject the removed matrix reference "./matrix"
    Given a temporary crud-parity fixture with "src/example.ts"
    And that file contains "import matrix = require('./matrix');"
    When the matrix import check scans the fixture
    Then the check exits with status 1
    And trimmed stderr is "src/example.ts: ./matrix"

  @api @regression @negative
  Scenario: [171.5] Reject the removed matrix reference "../src/matrix.js"
    Given a temporary crud-parity fixture with "test/example.spec.ts"
    And that file contains "import matrix = require('../src/matrix.js');"
    When the matrix import check scans the fixture
    Then the check exits with status 1
    And trimmed stderr is "test/example.spec.ts: ../src/matrix.js"
