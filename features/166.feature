# Run `node --test features/166.test.cjs`.
@issue-166
Feature: Reject crud-request references in package source and manifests
  As a maintainer of apso-packages
  I want workspace lint to reject any reference to the retired @apso/crud-request package
  So that packages cannot reintroduce the retired dependency

  @api @smoke @positive
  Scenario: [166.1] Accept package source and manifests without the retired package
    Given the workspace packages under "typescript/packages"
    When I run "bash typescript/scripts/no-server-imports.sh --all"
    Then the exit code is 0
    And "typescript/package.json" runs the check during "npm run lint"
    And ".github/workflows/ts.yml" runs "npm run lint"

  @api @critical @negative
  Scenario: [166.2] Reject a source reference to @apso/crud-request
    Given a package fixture with a source file that references "@apso/crud-request"
    When I run "bash typescript/scripts/no-server-imports.sh --all" against that fixture
    Then the exit code is not 0
    And the output names the offending file and "@apso/crud-request"

  @api @regression @negative
  Scenario: [166.3] Reject a manifest dependency on @apso/crud-request
    Given a package fixture whose "package.json" lists "@apso/crud-request" in any dependency section
    When I run "bash typescript/scripts/no-server-imports.sh --all" against that fixture
    Then the exit code is not 0
    And the output names "package.json" and the dependency section

  @api @critical @security
  Scenario: [166.4] Refuse a package change that restores the retired dependency
    Given a fixture that restores a "crud-request" directory or declares "@apso/crud-request" in a package manifest or config
    When I run "bash typescript/scripts/no-server-imports.sh --all" against that fixture
    Then the exit code is not 0

  @api @regression @negative
  Scenario: [166.5] Keep existing server-dependency checks in single-package mode
    Given a client-safe package fixture with a server framework in "package.json" or "src/"
    When I run "bash typescript/scripts/no-server-imports.sh <pkg>" against that fixture
    Then the exit code is not 0
    And the output reports the server dependency violation
