@issue-142
Feature: Name the missing npm Trusted Publisher setting when npm publish fails with ENEEDAUTH
  As a maintainer of apso-packages
  I want auto-release.sh to print one clear error when npm publish has no auth
  So that I know which npmjs.com setting to add for the failed package

  Background:
    Given a clean checkout of the PR branch
    And a stub "npm" first on PATH that records each "npm publish" call
    And a temporary package directory with package.json name "@apso/logging" and version "0.2.0"

  @api @critical @negative
  Scenario: [142.1] Print one error that names the npm Trusted Publisher setting when npm publish fails with ENEEDAUTH
    Given the stub "npm publish" prints "npm error code ENEEDAUTH" to stderr and exits 42
    When I run "bash .github/scripts/auto-release.sh publish-npm <dir> @apso/logging LOGGING 0.2.0"
    Then the exit code is 42
    And the output has "npm error code ENEEDAUTH"
    And stderr has exactly 1 line that starts with "::error::" and has "Trusted Publisher"
    And that line is "::error::[LOGGING] npm publish of @apso/logging@0.2.0 failed with ENEEDAUTH: add the npm Trusted Publisher for @apso/logging on npmjs.com (Settings > Trusted Publisher > GitHub Actions: organization apsoai, repository apso-packages, workflow auto-release.yml, no environment, npm publish allowed). See RELEASING.md."

  @api @smoke @positive
  Scenario: [142.2] Publish a package with no auth error when npm publish succeeds
    Given the stub "npm publish" exits 0
    When I run "bash .github/scripts/auto-release.sh publish-npm <dir> @apso/logging LOGGING 0.2.0"
    Then the exit code is 0
    And the stub recorded 1 "npm publish" call in "<dir>"
    And the output has no "Trusted Publisher"

  @api @regression @edge-case
  Scenario: [142.3] Print no Trusted Publisher error when npm publish fails for a different cause
    Given the stub "npm publish" prints "npm error code E403" to stderr and exits 1
    When I run "bash .github/scripts/auto-release.sh publish-npm <dir> @apso/logging LOGGING 0.2.0"
    Then the exit code is 1
    And the output has "npm error code E403"
    And the output has no "Trusted Publisher"

  @api @regression @positive
  Scenario: [142.4] Keep the release version guard checks green
    When I run "bash .github/scripts/test-version-guard.sh"
    Then the exit code is 0
    And the output has no line that starts with "FAIL"

  @api @critical @negative
  Scenario: [142.5] Fail only @apso/logging in prepare when its npm publish fails with ENEEDAUTH
    Given a temporary git repo with the package layout of the prepare simulation in ".github/scripts/test-version-guard.sh"
    And "@apso/logging" and "@apso/mcp" changed since their last tags
    And the stub "npm publish" prints "npm error code ENEEDAUTH" and exits 1 for "@apso/logging@0.2.0" only
    When I run "bash .github/scripts/auto-release.sh prepare" in the temporary repo with GITHUB_ENV set
    Then the output has exactly 1 line that starts with "::error::[LOGGING] npm publish of @apso/logging@0.2.0 failed with ENEEDAUTH"
    And the output has "::error::[LOGGING] release prep failed"
    And GITHUB_ENV has "LOGGING_RELEASE=false" and "RELEASE_FAILED=1"
    And GITHUB_ENV has "MCP_RELEASE=true"
    And "typescript/packages/logging/package.json" has the same content as before the run
