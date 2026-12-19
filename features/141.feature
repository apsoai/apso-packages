@issue-141
Feature: Align Go CI workflows with go/domainevents/go.mod
  As a maintainer of apso-packages
  I want both Go workflows to install Go from go/domainevents/go.mod and block toolchain downloads in go.yml
  So that CI tests the declared Go version and fails fast on a mismatch

  Background:
    Given a clean checkout of the PR branch

  @e2e @smoke @positive
  Scenario: [141.1] Configure both workflows to read the Go version from go/domainevents/go.mod
    When I parse ".github/workflows/go.yml" and ".github/workflows/auto-release.yml"
    Then each "actions/setup-go@v5" step sets "go-version-file" to "go/domainevents/go.mod"
    And no "actions/setup-go@v5" step sets "go-version"
    And job "build-test" in ".github/workflows/go.yml" sets env "GOTOOLCHAIN" to "local"
    And ".github/workflows/auto-release.yml" does not set env "GOTOOLCHAIN" to "local" at workflow, job, or step scope

  @e2e @critical @positive
  Scenario: [141.2] Pass go.yml vet, build, and test with GOTOOLCHAIN=local
    Given ".github/workflows/go.yml" has no "Resolve dependencies" step
    And ".github/workflows/go.yml" has no step that runs "go get" or "go mod tidy"
    When I run "GOTOOLCHAIN=local sh -c 'go vet ./... && go build ./... && go test ./...'" in "go/domainevents"
    Then the exit code is 0
    And "go/domainevents/go.mod" and "go/domainevents/go.sum" remain unchanged

  @e2e @critical @negative
  Scenario: [141.3] Fail the go.yml Go check when go.mod requires a newer Go version than the local toolchain
    Given a temporary copy of "go/domainevents" whose "go.mod" sets "go 1.99"
    When I run "GOTOOLCHAIN=local go vet ./..." in the temporary directory
    Then the exit code is not 0
    And the output has "GOTOOLCHAIN=local"
    And the output has "requires go >= 1.99"

  @e2e @regression @edge-case
  Scenario: [141.4] Satisfy the go directive in every tracked go.mod file across both workflows
    When I read the "go" directive in every tracked "go.mod" file
    And I resolve the configured Go version in ".github/workflows/go.yml" and ".github/workflows/auto-release.yml"
    Then each workflow resolves a Go version greater than or equal to every "go.mod" directive
    And each resolved Go version is at least "1.24"
