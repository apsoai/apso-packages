@issue-211
Feature: create_file_link on the external MCP address with the operator session in X-Apso-Operator-Token
  As a platform operator who works as a signed-in user of a storage-enabled service
  I want the tool create_file_link on "/mcp"
  So that I can share one version of a file of the tenant in my user token

  Background:
    Given an app with mountMcp and a stub storage API on 127.0.0.1 that records each request and stores the uploaded bytes
    And the storage configuration has the baseURL of the stub with the base path "/api/", and scope paths in the steps start after "/api"
    And that configuration has workspace "1", service "2", environment "staging" and bucket "5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f"
    And the applicationToken callback returns "app-acme" for tenant "acme" and "app-globex" for tenant "globex"
    And McpAuth.verify accepts "Bearer good" on "/mcp" as tenant "acme" with the grants "upload", "write", "list", "download" and "remove"
    And tenant "acme" has the file "invoice.pdf" with object id "object-1" and current version "2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d"

  @api @smoke @positive
  Scenario: [211.1] Create a file link for the tenant of the user token
    When a client with "Bearer good" and X-Apso-Operator-Token "operator-session" calls create_file_link on "/mcp" with name "invoice.pdf"
    Then the storage API receives a POST to "/workspaces/1/services/2/environments/staging/tenants/acme/storage/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/objects/object-1/links"
    And the link request header "Authorization" is "Bearer operator-session"
    And the link request body is {"version":"2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d","expiresIn":3600}
    And the list request has Authorization "ApsoApplication app-acme"
    And no storage API request has the header "x-apso-operator-token" or contains "Bearer good"
    And the tool result has isError false and is the url and expiresIn from the storage API

  @api @critical @positive
  Scenario: [211.2] List create_file_link when the request has the operator header
    When a client with "Bearer good" and X-Apso-Operator-Token "operator-session" lists the tools on "/mcp"
    Then the tool names are upload_file, download_file, list_files, delete_file and create_file_link
    And the storage API receives no request

  @api @critical @negative
  Scenario: [211.3] Omit create_file_link from the tool list without the operator header
    Given a client with "Bearer good" and X-Apso-Operator-Token "operator-session" listed create_file_link on "/mcp"
    When a client with "Bearer good" and no X-Apso-Operator-Token lists the tools on "/mcp"
    Then the tool names are upload_file, download_file, list_files and delete_file

  @api @critical @negative @security
  Scenario: [211.4] Refuse a create_file_link call without the operator header
    When a client with "Bearer good" and no X-Apso-Operator-Token calls create_file_link on "/mcp" with name "invoice.pdf"
    Then the tool result has isError true and is {"status":401,"message":"A platform user session is required to issue links"}
    And the storage API receives no request
    And the applicationToken callback receives no call

  @api @critical @security @edge-case
  Scenario Outline: [211.5] Use an operator header only when it has one safe value
    When a client with "Bearer good" and <operator header> lists the tools on "/mcp" and calls create_file_link with name "invoice.pdf"
    Then create_file_link is <listed> in the tool list
    And the tool result has <result>
    And the storage API receives <count> requests and the applicationToken callback receives <calls> calls

    Examples:
      | operator header                                                | listed  | result                      | count | calls |
      | X-Apso-Operator-Token with 8192 letters                        | present | isError false               | 2     | 1     |
      | X-Apso-Operator-Token with 8193 letters                        | absent  | isError true and status 401 | 0     | 0     |
      | an empty X-Apso-Operator-Token                                 | absent  | isError true and status 401 | 0     | 0     |
      | X-Apso-Operator-Token "Bearer operator-session"                | absent  | isError true and status 401 | 0     | 0     |
      | X-Apso-Operator-Token "session-a,session-b"                    | absent  | isError true and status 401 | 0     | 0     |
      | two X-Apso-Operator-Token headers, "session-a" and "session-b" | absent  | isError true and status 401 | 0     | 0     |

  @api @critical @security
  Scenario: [211.6] Refuse a link for a file of a different tenant
    Given tenant "globex" has the file "secret.pdf" and tenant "acme" has no file with that name
    When a client with "Bearer good" and X-Apso-Operator-Token "operator-session" calls create_file_link with name "secret.pdf" and tenant "globex"
    Then the tool result has isError true and is {"status":404,"message":"File not found"}
    And each storage API request path contains "/tenants/acme/"
    And the storage API receives no link request

  @api @critical @security
  Scenario Outline: [211.7] Keep the operator session out of route handler requests and log lines
    Given the app has the marked route list_notes, whose handler records the request headers
    And McpAuth.verify on "<address>" accepts the client and records the request headers
    And a middleware before mountMcp reads req.headersDistinct first, and records req.headers, req.headersDistinct, req.rawHeaders and req.apso when the response finishes
    And a spy records each write to stdout, stderr and the console methods
    When the client with X-Apso-Operator-Token "operator-session" calls list_notes and create_file_link on "<address>"
    Then the list_notes handler ran 1 time
    And no recorded header set, req.apso value, write or tool result contains "operator-session"

    Examples:
      | address       |
      | /mcp          |
      | /mcp/internal |

  @api @regression @negative
  Scenario: [211.8] Serve no create_file_link on the internal address
    Given McpAuth.verify accepts "Bearer operator" on "/mcp/internal" as tenant "acme" with all grants
    When a client with "Bearer operator" and X-Apso-Operator-Token "operator-session" lists the tools on "/mcp/internal"
    Then the tool names are upload_file, download_file, list_files and delete_file
    When the client calls create_file_link on "/mcp/internal" with name "invoice.pdf"
    Then the tool result has isError true with the text "Unknown tool create_file_link"
    And the storage API receives no request

  @api @regression @positive
  Scenario: [211.9] Allow X-Apso-Operator-Token in the CORS allowed headers
    Given the allowed origin "https://agent.example.com"
    When a browser sends OPTIONS to "/mcp" from that origin with no Access-Control-Request-Headers
    Then the response status is 204
    And the header "Access-Control-Allow-Headers" contains "X-Apso-Operator-Token"

  @api @regression @edge-case
  Scenario: [211.10] Stop startup when a marked route has the name of the link tool on the external address
    Given an app with a storage configuration and a marked route with the name create_file_link
    When mountMcp runs with an external McpAuth
    Then it throws an error that has "already named "create_file_link""
    When mountMcp runs with an internal McpAuth and no external McpAuth
    Then it throws no error

  @api @critical @security
  Scenario: [211.11] Refuse an operator session without a verified user
    When a client with X-Apso-Operator-Token "operator-session" and no Authorization header sends a create_file_link call to "/mcp"
    Then the response status is 401
    And the storage API receives no request

  @api @regression @edge-case
  Scenario: [211.12] Limit an upload to 1 MiB
    When the client with "Bearer good" calls upload_file with 1048576 bytes
    Then the tool result has isError false
    And the storage API receives 1 request with a body of 1048576 bytes
    When the client calls upload_file with 1048577 bytes, and then with 1048579 bytes
    Then each tool result has isError true and is {"status":413,"message":"The file is larger than 1 MiB"}
    And the storage API receives no more requests
    And the applicationToken callback receives no more calls

  @api @regression @edge-case
  Scenario: [211.13] Limit a download to 1 MiB
    Given tenant "acme" has the file "max.bin" of 1048576 bytes and the file "large.bin" of 1048577 bytes
    When the client with "Bearer good" calls download_file with name "max.bin"
    Then the tool result has isError false and size 1048576
    When the client calls download_file with name "large.bin"
    Then the tool result has isError true and is {"status":413,"message":"The file is larger than 1 MiB"}

  @api @critical @security
  Scenario Outline: [211.14] Remove the operator header from each request to an MCP address
    Given a middleware before mountMcp records req.headers, req.headersDistinct and req.rawHeaders when the response finishes
    When a client sends X-Apso-Operator-Token "operator-session" to "/mcp" of <app> with <request>
    Then the result is <result>
    And no recorded header set contains "operator-session"

    Examples:
      | app                                         | request                                    | result                                |
      | an app with storage                         | no Authorization header                    | status 401                            |
      | an app with storage                         | the Origin "https://evil.example.com"      | status 403                            |
      | an app with storage                         | a tool list and a second header "session-b" | status 200 without create_file_link   |
      | an app with list_notes and no storage       | a list_notes call                          | status 200, and list_notes does not receive the header |
