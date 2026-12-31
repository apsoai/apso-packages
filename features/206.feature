@issue-206
Feature: create_file_link on the internal MCP address of a storage-enabled service
  As an operator who calls the internal MCP address with a platform session
  I want the tool create_file_link
  So that I can share one version of a file when the platform permits it

  Background:
    Given an app with mountMcp and a stub storage API on 127.0.0.1 that records each request and stores the uploaded bytes
    And the storage configuration has the baseURL of the stub with the base path "/api/", and scope paths in the steps start after "/api"
    And that configuration has workspace "1", service "2", environment "staging" and bucket "5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f"
    And the applicationToken callback returns "app-acme" for tenant "acme" and "app-globex" for tenant "globex"
    And McpAuth.verify accepts "Bearer good" on "/mcp" as tenant "acme" with the grants "upload", "write", "list", "download" and "remove"
    And McpAuth.verify accepts "Bearer operator" on "/mcp/internal" as tenant "acme" with the same grants
    And tenant "acme" has the file "invoice.pdf" with object id "object-1" and current version "2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d"

  @api @smoke @positive
  Scenario: [206.1] Create a file link with the credential of the operator
    When an MCP client with "Bearer operator" calls create_file_link on "/mcp/internal" with name "invoice.pdf"
    Then the storage API receives a POST to "/workspaces/1/services/2/environments/staging/tenants/acme/storage/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/objects/object-1/links"
    And the request header "Authorization" is "Bearer operator"
    And the request body is {"version":"2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d","expiresIn":3600}
    And the tool result has isError false and is the url and expiresIn from the storage API
    Given McpAuth.verify also accepts "bearer operator" on "/mcp/internal"
    When a client with "bearer operator" calls create_file_link with name "invoice.pdf"
    Then the link request header "Authorization" is "Bearer operator"

  @api @regression @edge-case
  Scenario: [206.2] Create a link for a selected file version
    Given "invoice.pdf" has the current version "2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d" and the older version "9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f"
    When the client calls create_file_link with name "invoice.pdf", version "9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f" and expiresIn 600
    Then the link request body is {"version":"9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f","expiresIn":600}
    And the tool result has expiresIn 600

  @api @critical @security
  Scenario: [206.3] Keep create_file_link off the address for end users
    When a client with "Bearer good" lists the tools on "/mcp"
    Then the storage tool names are upload_file, download_file, list_files and delete_file
    When the client with "Bearer good" calls create_file_link on "/mcp" with name "invoice.pdf"
    Then the tool result has isError true with the text "Unknown tool create_file_link"
    And the storage API receives no request

  @api @critical @security
  Scenario Outline: [206.4] Return no link when the platform refuses the operator
    Given the link response status is <status> with message "<message>"
    When the client with "Bearer operator" calls create_file_link with name "invoice.pdf"
    Then the tool result has isError true and is {"status":<status>,"message":"<message>"}
    And the storage API receives 1 link request

    Examples:
      | status | message                    |
      | 401    | Invalid or expired session |
      | 403    | Storage operation denied   |

  @api @critical @security
  Scenario Outline: [206.5] Refuse a call that has no Bearer credential
    Given McpAuth.verify on "/mcp/internal" accepts x-api-key "sk_good" as tenant "acme" with all grants
    When a client with x-api-key "sk_good" and <authorization> calls create_file_link with name "invoice.pdf"
    Then the tool result has isError true and is {"status":401,"message":"A platform user session is required to issue links"}
    And the storage API receives no request

    Examples:
      | authorization                              |
      | no Authorization header                    |
      | Authorization "ApsoApplication app-acme"   |
      | Authorization "Bearer"                     |
      | Authorization "Bearer a b"                 |

  @api @critical @security
  Scenario: [206.6] Omit create_file_link when the internal address ignores the Authorization header
    Given McpAuth.verify on "/mcp/internal" accepts x-api-key "sk_good" as tenant "acme" with all grants
    And the internal McpAuth has ignoredHeaders ["Authorization"]
    When a client with x-api-key "sk_good" and Authorization "Bearer operator" lists the tools on "/mcp/internal"
    Then the tool names are upload_file, download_file, list_files and delete_file
    When the client calls create_file_link with name "invoice.pdf"
    Then the tool result has isError true with the text "Unknown tool create_file_link"
    And the storage API receives no request

  @api @critical @security
  Scenario: [206.7] Ignore scope values in the arguments of create_file_link
    When the client calls create_file_link with name "invoice.pdf" plus tenant "globex", workspace "9", service "9", environment "production" and bucket "other"
    Then each storage API request path starts with "/workspaces/1/services/2/environments/staging/tenants/acme/storage/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/"
    And the input schema of create_file_link has only the properties name, version and expiresIn

  @api @critical @security
  Scenario: [206.8] Keep the credential of each operator in its own request
    Given McpAuth.verify accepts "Bearer operator2" on "/mcp/internal" as tenant "globex" with all grants
    And tenant "globex" has the file "invoice.pdf" with object id "object-1"
    And the storage configuration object is frozen
    When a client with "Bearer operator" and a client with "Bearer operator2" call create_file_link at the same time
    Then the "acme" link request has Authorization "Bearer operator"
    And the "globex" link request has Authorization "Bearer operator2"
    And the list request of each tenant has Authorization "ApsoApplication app-acme" or "ApsoApplication app-globex" for that tenant
    And the storage configuration object has the same fields and values as before the calls

  @api @critical @negative
  Scenario: [206.9] Return the status, code and message of a StorageError in the link result
    Given the link response status is 503 with code "STORAGE_UNAVAILABLE" and message "Storage unavailable"
    When the client calls create_file_link with name "invoice.pdf"
    Then the tool result has isError true and is {"status":503,"code":"STORAGE_UNAVAILABLE","message":"Storage unavailable"}
    When the client calls create_file_link with name "missing.pdf"
    Then the tool result has isError true and is {"status":404,"message":"File not found"}
    And the storage API receives no link request for "missing.pdf"

  @api @critical @negative
  Scenario Outline: [206.10] Reject invalid link arguments before a storage request
    When the client calls create_file_link with <arguments>
    Then the tool result has isError true, status 400 and a message that names <field>
    And the storage API receives no request

    Examples:
      | arguments                               | field     |
      | no name                                 | name      |
      | name "a.txt" and version "all"          | version   |
      | name "a.txt" and version null           | version   |
      | name "a.txt" and expiresIn null         | expiresIn |
      | name "a.txt" and expiresIn 0            | expiresIn |
      | name "a.txt" and expiresIn 1.5          | expiresIn |
      | name "a.txt" and expiresIn 604801       | expiresIn |
      | name "a.txt" and expiresIn "600"        | expiresIn |

  @api @critical @security
  Scenario: [206.11] Reject a link call from a caller without the download grant
    Given McpAuth.verify on "/mcp/internal" returns tenant "acme" with each grant except "download"
    When the client calls create_file_link with name "invoice.pdf"
    Then the tool result has isError true, status 403 and message "Missing storage grant: download"
    And the storage API receives no request

  @api @critical @security
  Scenario: [206.12] Keep the link and the credential out of the logs
    Given a spy records each write to stdout, stderr and the console methods
    When the client with "Bearer operator" calls create_file_link with link response statuses 200, 401, 403 and 503
    Then no recorded write contains "operator" or the url from the storage API
    And no tool result contains "operator"

  @api @regression @edge-case
  Scenario: [206.13] Keep the four file tools and consumers without storage the same
    When a client with "Bearer operator" lists the tools on "/mcp/internal"
    Then the list has upload_file, download_file, list_files, delete_file and create_file_link
    And create_file_link has readOnlyHint false and destructiveHint false
    When the client calls each of the 4 file tools with valid arguments
    Then each storage API request has Authorization "ApsoApplication app-acme"
    Given an app with the marked routes list_notes and publish_note, an internal McpAuth and no storage configuration
    When the client lists the tools on "/mcp/internal"
    Then the tool names are "list_notes" and "publish_note"

  @api @regression @edge-case
  Scenario: [206.14] Stop startup only when a marked route name conflicts with a served link tool
    Given an app with a storage configuration and a marked route with the name create_file_link
    When mountMcp runs with an internal McpAuth
    Then it throws an error that has "already named "create_file_link""
    When mountMcp runs with no internal McpAuth
    Then it throws no error
    When mountMcp runs with an internal McpAuth that has ignoredHeaders ["Authorization"]
    Then it throws no error

  @api @regression @positive
  Scenario: [206.15] Name create_file_link on the MCP request for the audit log
    Given a middleware before mountMcp that reads req.apso.mcp when the response finishes
    And McpAuth.verify on "/mcp/internal" returns clientId "ops-agent"
    When the client calls create_file_link with name "invoice.pdf"
    Then the middleware reads {"tool":"create_file_link","clientId":"ops-agent"}

  @api @regression @edge-case
  Scenario Outline: [206.16] Accept the minimum and the maximum link lifetime
    When the client calls create_file_link with name "invoice.pdf" and expiresIn <seconds>
    Then the link request body has expiresIn <seconds>
    And the tool result has expiresIn <seconds>

    Examples:
      | seconds |
      | 1       |
      | 604800  |
