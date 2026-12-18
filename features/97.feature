@issue-97
Feature: Supported scopes in the MCP 401 sign-in challenge
  As a developer whose API serves MCP tools with OAuth sign-in
  I want the 401 that starts sign-in to name the scopes my API supports
  So that an MCP client requests exactly those scopes from the identity provider

  @api @critical @positive
  Scenario: [97.1] Include the supported scopes in the 401 challenge of an address with sign-in
    Given /mcp has sign-in with authorizationServers ["https://login.example.com/"] and scopesSupported ["notes:read", "notes:write"]
    When I POST "/mcp" with no Authorization header
    Then the response status is 401
    And the WWW-Authenticate header is 'Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp", scope="notes:read notes:write"'

  @api @regression @positive
  Scenario: [97.2] Keep the scope in the challenge when the request carries an invalid token
    Given /mcp has sign-in with authorizationServers ["https://login.example.com/"] and scopesSupported ["notes:read", "notes:write"]
    When I POST "/mcp" with Authorization "Bearer expired"
    Then the response status is 401
    And the WWW-Authenticate header is 'Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp", scope="notes:read notes:write", error="invalid_token"'

  @api @regression @negative
  Scenario: [97.3] Send no scope in the challenge when no supported scopes are configured
    Given /mcp has sign-in with authorizationServers ["https://login.example.com/"] and no scopesSupported
    When I POST "/mcp" with no Authorization header
    Then the response status is 401
    And the WWW-Authenticate header is 'Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp"'
    When I POST "/mcp" with Authorization "Bearer expired"
    Then the response status is 401
    And the WWW-Authenticate header is 'Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp", error="invalid_token"'

  @api @regression @edge-case
  Scenario: [97.4] Send no scope in the challenge when scopesSupported is an empty list
    Given /mcp has sign-in with authorizationServers ["https://login.example.com/"] and scopesSupported []
    When I POST "/mcp" with Authorization "Bearer expired"
    Then the response status is 401
    And the WWW-Authenticate header is 'Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp", error="invalid_token"'

  @api @regression @edge-case
  Scenario: [97.5] Send a plain 401 with no challenge on an address without sign-in
    Given /mcp/internal has a check with authorizationServers [] and scopesSupported ["notes:read"]
    When I POST "/mcp/internal" with no credentials
    Then the response status is 401
    And the response has no WWW-Authenticate header
    And the response body is {"error":"unauthorized"}

  @api @regression @edge-case
  Scenario: [97.6] Each address with sign-in names its own scopes
    Given /mcp has sign-in with authorizationServers ["https://login.example.com/"] and scopesSupported ["notes:read"]
    And /mcp/internal has a check with authorizationServers ["https://app.example.com"] and scopesSupported ["admin"]
    When I POST "/mcp/internal" with no credentials
    Then the WWW-Authenticate header is 'Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp/internal", scope="admin"'
    When I POST "/mcp" with no Authorization header
    Then the WWW-Authenticate header is 'Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp", scope="notes:read"'

  @api @regression @edge-case
  Scenario: [97.7] Leave out scope entries that are not valid scope tokens
    Given /mcp has sign-in with authorizationServers ["https://login.example.com/"] and scopesSupported ["notes:read", "", "bad scope", "x\"y"]
    When I POST "/mcp" with no Authorization header
    Then the response status is 401
    And the WWW-Authenticate header is 'Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp", scope="notes:read"'

  @api @critical @security
  Scenario: [97.8] Refuse a request without a valid token even when supported scopes are configured
    Given /mcp has sign-in with authorizationServers ["https://login.example.com/"] and scopesSupported ["notes:read", "notes:write"]
    When I POST "/mcp" a tools/list request with Authorization "Bearer expired"
    Then the response status is 401
    And the response body is {"error":"unauthorized"}
