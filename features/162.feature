@issue-162
Feature: Remove the obsolete crud-parity comparison runner and matrix
  As an apso-packages maintainer
  I want the remaining suite to reject imports of the removed matrix
  So that the obsolete comparison runner stays removed

  @api @smoke @positive
  Scenario: [162.1] Pass the remaining suite after the comparison test is removed
    Given the file "typescript/packages/crud-parity/src/app-nestjsx.ts"
    When the matrix import check scans the remaining crud-parity source and tests
    Then the check exits with status 0
    And "typescript/packages/crud-parity/test/parity.spec.ts" does not exist
    And "typescript/packages/crud-parity/src/matrix.ts" does not exist
    And "typescript/packages/crud-parity/src/app-nestjsx.ts" exists

  @api @critical @negative
  Scenario: [162.2] Reject an import of the removed matrix
    Given a temporary crud-parity fixture with "test/example.spec.ts"
    And that file imports MATRIX from "../src/matrix"
    When the matrix import check scans the fixture
    Then the check exits with a nonzero status
    And the error names "test/example.spec.ts"
    And the error names "../src/matrix"
