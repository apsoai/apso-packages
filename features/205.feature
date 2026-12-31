@issue-205
Feature: Hosted MCP file tools in @apso/mcp for storage-enabled services
  As an agent that calls the MCP endpoint of a storage-enabled service
  I want the tools upload_file, download_file, list_files and delete_file
  So that I can use the files of my tenant with the grants that the service gives me

  Background:
    Given an app with mountMcp and a stub storage API on 127.0.0.1 that records each request and stores the uploaded bytes
    And the storage configuration has the baseURL of the stub with the base path "/api/", and scope paths in the steps start after "/api"
    And that configuration has workspace "1", service "2", environment "staging" and bucket "5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f"
    And the applicationToken callback returns "app-acme" for tenant "acme" and "app-globex" for tenant "globex"
    And McpAuth.verify accepts "Bearer good" as tenant "acme" with the grants "upload", "write", "list", "download" and "remove"

  @api @smoke @positive
  Scenario: [205.1] Upload a file and download identical bytes through the storage tools
    When an MCP client with "Bearer good" calls upload_file with name "invoice.pdf", contentType "application/pdf" and content "AP+A"
    Then the storage API receives a POST to "/workspaces/1/services/2/environments/staging/tenants/acme/storage/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/objects?name=invoice.pdf"
    And the request header "Authorization" is "ApsoApplication app-acme"
    And the request headers "X-File-Content-Type" is "application/pdf" and "X-File-Size" is "3"
    And the request body is the bytes [0, 255, 128]
    And the tool result has the object id, name and versionId from the storage API
    When the client calls download_file with name "invoice.pdf"
    Then the tool result is {"name":"invoice.pdf","size":3,"content":"AP+A"}

  @api @regression @positive
  Scenario: [205.2] List the files in the provisioned bucket page by page
    Given the first list response has hasMore true and nextCursor "a+b"
    When the client calls list_files with limit 1 and filter "inv", and then with limit 1, filter "inv" and cursor "a+b"
    Then the first request URL ends with "/objects?limit=1&filter=inv"
    And the second request URL ends with "/objects?limit=1&cursor=a%2Bb&filter=inv"
    And each tool result has the objects, count, hasMore and nextCursor from the storage API

  @api @critical @security
  Scenario Outline: [205.3] Reject a caller without the required storage grant
    Given McpAuth.verify returns tenant "acme" with each grant except "<grant>"
    When the client calls <tool> with valid arguments
    Then the tool result has isError true, status 403 and message "Missing storage grant: <grant>"
    And the storage API receives no request
    And the applicationToken callback receives no call

    Examples:
      | tool          | grant    |
      | upload_file   | upload   |
      | upload_file   | write    |
      | download_file | download |
      | list_files    | list     |
      | delete_file   | remove   |

  @api @critical @security
  Scenario: [205.4] Ignore tenant, workspace, service, environment and bucket values in tool arguments
    When the client calls each storage tool with valid arguments plus tenant "globex", workspace "9", service "9", environment "production" and bucket "other"
    Then each storage API request path starts with "/workspaces/1/services/2/environments/staging/tenants/acme/storage/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/"
    And no storage tool input schema has a property tenant, workspace, service, environment or bucket

  @api @critical @security
  Scenario: [205.5] Keep each request in the tenant of its verified caller
    Given McpAuth.verify accepts "Bearer other" as tenant "globex" with all grants
    And tenant "acme" has the file "invoice.pdf" and tenant "globex" has no file
    When a client with "Bearer good" and a client with "Bearer other" call list_files at the same time
    Then the "acme" request has the tenant "acme" in its path and Authorization "ApsoApplication app-acme"
    And the "globex" request has the tenant "globex" in its path and Authorization "ApsoApplication app-globex"
    When the client with "Bearer other" calls download_file with name "invoice.pdf"
    Then the tool result has isError true and is {"status":404,"message":"File not found"}

  @api @critical @security
  Scenario Outline: [205.6] Reject a caller whose verified claims have no valid tenant
    Given the caller callback returns <caller> for the verified claims
    When the client calls list_files
    Then the tool result has isError true, status 403 and message "No storage access for this caller"
    And the storage API receives no request

    Examples:
      | caller                                     |
      | undefined                                  |
      | tenant "" with all grants                  |
      | tenant ".." with all grants                |
      | no tenant field and all grants             |
      | tenant "acme" with grants "all"            |
      | tenant "acme/storage/../x" with all grants |

  @api @critical @negative
  Scenario: [205.7] Return the status, code and message of a StorageError in the tool result
    Given the upload response status is 409 with code "STORAGE_CAPACITY_EXCEEDED" and message "Storage capacity exceeded"
    When the client calls upload_file with name "invoice.pdf" and content "AP+A"
    Then the tool result has isError true and is {"status":409,"code":"STORAGE_CAPACITY_EXCEEDED","message":"Storage capacity exceeded"}
    And the storage API receives 1 request

  @api @critical @negative
  Scenario: [205.8] Return a storage refusal as a tool error
    Given the list response status is 403 with message "Storage operation denied"
    When the client calls list_files
    Then the tool result has isError true and is {"status":403,"message":"Storage operation denied"}
    Given the batch response for "invoice.pdf" has success false, status 409 and error "Storage conflict"
    When the client calls delete_file with name "invoice.pdf"
    Then the tool result has isError true and is {"status":409,"message":"Storage conflict"}

  @api @regression @edge-case
  Scenario: [205.9] Delete only the selected file version
    Given "invoice.pdf" has the current version "2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d" and the older version "9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f"
    When the client calls delete_file with name "invoice.pdf" and version "9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f"
    Then the storage API receives 1 batch entry with operation "remove" and version "9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f"
    And the current version "2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d" stays in the stub

  @api @regression @edge-case
  Scenario: [205.10] Delete the complete file when the caller gives no version
    Given "invoice.pdf" has 2 versions
    When the client calls delete_file with name "invoice.pdf"
    Then the storage API receives 1 batch entry with operation "remove" and version "all"
    And list_files returns no file with name "invoice.pdf"

  @api @critical @negative
  Scenario Outline: [205.11] Reject invalid tool arguments before a storage request
    When the client calls <tool> with <arguments>
    Then the tool result has isError true, status 400 and a message that names <field>
    And the storage API receives no request

    Examples:
      | tool          | arguments                               | field   |
      | upload_file   | content "AP+A" and no name              | name    |
      | upload_file   | name "a.txt" and content "not base64!"  | content |
      | upload_file   | name "a.txt" and no content             | content |
      | upload_file   | name "a.txt", content "AP+A" and contentType "a\r\nb" | contentType |
      | download_file | name 7                                  | name    |
      | download_file | name ""                                 | name    |
      | list_files    | limit 0                                 | limit   |
      | list_files    | limit 1.5                               | limit   |
      | list_files    | cursor 7                                | cursor  |
      | delete_file   | name "a.txt" and version ""             | version |
      | delete_file   | name "a.txt" and version "all"          | version |

  @api @regression @edge-case
  Scenario: [205.12] Register no storage tool when the storage configuration is absent
    Given the app has no storage option, and its MCP_STORAGE provider returns undefined
    When the client lists the tools
    Then the tool names are "list_notes" and "publish_note"
    And upload_file returns isError true with the text "Unknown tool upload_file"
    And an app with no marked route and no storage configuration answers 404 on "/mcp"

  @api @critical @positive
  Scenario: [205.13] Serve the storage tools next to the route tools and in an app with no marked route
    Given the storage configuration comes from an MCP_STORAGE provider
    When the client lists the tools of an app with the marked routes list_notes and publish_note
    Then the list has these 2 tools and upload_file, download_file, list_files and delete_file
    And list_files and download_file have readOnlyHint true
    And upload_file and delete_file have destructiveHint true
    When the client lists the tools of an app with no marked route
    Then the list has only the 4 storage tools

  @api @critical @security
  Scenario Outline: [205.14] Stop startup when the storage configuration is not safe
    Given an app with a storage configuration and <condition>
    When mountMcp runs
    Then it throws an error that has "<text>"

    Examples:
      | condition                                | text                            |
      | no McpAuth on any address                | MCP_AUTH or MCP_INTERNAL_AUTH   |
      | service ".."                             | service                         |
      | no workspace value                       | workspace                       |
      | baseURL "not a url"                      | baseURL                         |
      | an empty bucket                          | bucket                          |
      | a marked route with the name upload_file | already named "upload_file"     |

  @api @critical @security
  Scenario: [205.15] Hide an unexpected callback error from the caller
    Given the applicationToken callback throws an Error with message "key secret-pem is invalid"
    When the client calls list_files
    Then the tool result has isError true and is {"status":500,"message":"Storage request failed"}
    And the tool result does not contain "secret-pem"
    Given the caller callback throws an Error with message "key secret-pem is invalid"
    When the client calls list_files
    Then the tool result has isError true and is {"status":500,"message":"Storage request failed"}
    Given the batch response has an empty results list
    When the client calls delete_file with name "invoice.pdf"
    Then the tool result has isError true and is {"status":500,"message":"Storage request failed"}

  @api @regression @positive
  Scenario: [205.16] Export the storage types from the package entry point
    Given a consumer project with skipLibCheck false, no DOM lib, no @nestjs/swagger and no @apso/sdk
    When the consumer imports MCP_STORAGE, McpStorage, McpStorageCaller, McpStorageGrant and McpOptions from "@apso/mcp"
    Then tsc reports no error for declarations that the test builds from the current source

  @api @critical @security
  Scenario: [205.17] Send no credential of the MCP request to the storage API
    When a client with "Bearer good", cookie "session=abc" and x-api-key "sk_test" calls each storage tool with valid arguments
    Then no storage API request has the header "cookie" or "x-api-key"
    And each storage API request has Authorization "ApsoApplication app-acme"

  @api @regression @positive
  Scenario: [205.18] Name the storage tool on the MCP request for the audit log
    Given a middleware before mountMcp that reads req.apso.mcp when the response finishes
    And McpAuth.verify returns clientId "claude-web"
    When the client calls delete_file with name "invoice.pdf"
    Then the middleware reads {"tool":"delete_file","clientId":"claude-web"}
