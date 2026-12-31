@issue-214
Feature: Per-call access hook and fixed storage tenant in the @apso/mcp file tools
  As a developer of a storage-enabled service
  I want an access hook that sees the claims, the operation and the file name of each file tool call
  So that my service can refuse one file, limit a list to one folder and always use one storage tenant

  Background:
    Given an app with mountMcp and a stub storage API on 127.0.0.1 that records each request and stores the uploaded bytes
    And the storage configuration has the baseURL of the stub with the base path "/api/", and scope paths in the steps start after "/api"
    And that configuration has workspace "1", service "2", environment "staging" and bucket "5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f"
    And the applicationToken callback returns "app-acme" for tenant "acme" and "app-default" for tenant "default"
    And McpAuth.verify accepts "Bearer good" as sub "user-a" and tenant "acme" with the grants "upload", "write", "list", "download" and "remove"
    And "the client" in the steps is an MCP client with "Bearer good"

  @api @smoke @positive
  Scenario: [214.1] Call the platform when the access hook permits the tool call
    Given the access hook returns {"allow":true}
    When the client calls upload_file with name "user-a/a.pdf" and content "AP+A"
    Then the storage API receives a POST to "/workspaces/1/services/2/environments/staging/tenants/acme/storage/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/objects?name=user-a%2Fa.pdf"
    And the tool result has isError false and name "user-a/a.pdf"

  @api @critical @negative @security
  Scenario Outline: [214.2] Return the hook message and send no request when the access hook refuses the call
    Given the access hook returns {"allow":false,"message":"Use your own folder"}
    When the client calls <tool> with valid arguments
    Then the tool result has isError true and is {"status":403,"message":"Use your own folder"}
    And the storage API receives no request
    And the applicationToken callback receives no call

    Examples:
      | tool          |
      | upload_file   |
      | download_file |
      | list_files    |
      | delete_file   |

  @api @critical @positive
  Scenario Outline: [214.3] Give the access hook the claims, the operation and the file name
    Given the access hook records its argument and returns {"allow":true}
    And tenant "acme" has the file "user-a/a.pdf"
    When the client calls <tool> with valid arguments and name "user-a/a.pdf"
    Then the access hook receives 1 call
    And its argument has the value that McpAuth.verify returned as claims, the operation "<operation>" and <name>

    Examples:
      | tool          | operation | name                    |
      | upload_file   | upload    | the name "user-a/a.pdf" |
      | download_file | download  | the name "user-a/a.pdf" |
      | delete_file   | remove    | the name "user-a/a.pdf" |
      | list_files    | list      | no name                 |

  @api @critical @positive @security
  Scenario Outline: [214.4] Limit list_files to the folder that the access hook returns
    Given tenant "acme" has the files "user-a/a.pdf", "user-a/2026/b.pdf", "user-ab/c.pdf" and "user-b/user-a/d.pdf"
    And the access hook returns {"allow":true,"prefix":"<prefix>"}
    When the client calls list_files with no arguments
    Then the request URL ends with "/objects?filter=user-a%2F"
    And the tool result has only the names "user-a/a.pdf" and "user-a/2026/b.pdf"
    And the tool result has count 2

    Examples:
      | prefix  |
      | user-a  |
      | user-a/ |

  @api @critical @negative @security
  Scenario Outline: [214.5] Refuse a list_files prefix argument outside the folder of the access hook
    Given the access hook returns {"allow":true,"prefix":"user-a/"}
    When the client calls list_files with prefix "<prefix>"
    Then the tool result has isError true and is {"status":403,"message":"prefix must be in the folder user-a/"}
    And the storage API receives no request
    And the applicationToken callback receives no call

    Examples:
      | prefix         |
      | user-b/        |
      | user-ab        |
      | user-b/user-a/ |

  @api @regression @edge-case
  Scenario: [214.6] Keep the current behavior when McpStorage has no access hook
    Given the storage configuration has no access hook and no tenant
    And tenant "acme" has the files "user-a/a.pdf" and "user-b/b.pdf"
    When the client calls list_files with limit 10 and filter ".pdf"
    Then the request URL ends with "/objects?limit=10&filter=.pdf"
    And the tool result is the response body of the storage API without a change
    When the client calls download_file with name "user-b/b.pdf"
    Then the tool result has isError false
    And each storage API request path contains "/tenants/acme/"

  @api @regression @positive
  Scenario Outline: [214.7] Send the storage request to the tenant that the service supplies
    Given the storage configuration has the tenant "default"
    And the caller callback returns <caller>
    When the client calls each of the 4 file tools with valid arguments
    Then each storage API request path contains "/tenants/default/"
    And each storage API request has Authorization "ApsoApplication app-default"

    Examples:
      | caller                          |
      | tenant "acme" with all grants   |
      | no tenant field and all grants  |

  @api @regression @security
  Scenario: [214.8] Do not call the access hook for create_file_link
    Given the access hook returns {"allow":false,"message":"Use your own folder"}
    And tenant "acme" has the file "invoice.pdf" with object id "object-1" and current version "2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d"
    When a client with "Bearer good" and X-Apso-Operator-Token "operator-session" calls create_file_link on "/mcp" with name "invoice.pdf"
    Then the tool result has isError false and is the url and expiresIn from the storage API
    And the access hook receives no call

  @api @critical @negative @security
  Scenario Outline: [214.9] Send no request when the access hook gives no valid decision
    Given the access hook <outcome>
    When the client calls <tool> with valid arguments
    Then the tool result has isError true and is {"status":500,"message":"Storage request failed"}
    And the storage API receives no request

    Examples:
      | tool        | outcome                                                        |
      | list_files  | throws a StorageError with message "secret-pem"                |
      | list_files  | returns a Promise that rejects with message "secret-pem"       |
      | list_files  | returns undefined                                              |
      | list_files  | returns true                                                   |
      | list_files  | returns allow "false"                                          |
      | list_files  | returns null                                                   |
      | list_files  | returns allow false with no message                            |
      | list_files  | returns allow false with message " "                           |
      | list_files  | returns allow false with message 7                             |
      | list_files  | returns allow true and the key prefix with the value undefined |
      | list_files  | returns allow true and prefix ""                               |
      | list_files  | returns allow true and prefix "/"                              |
      | list_files  | returns allow true and prefix "user-a/../user-b"               |
      | upload_file | returns allow true and prefix "user-a/"                        |

  @api @critical @negative @security
  Scenario Outline: [214.10] Refuse a file name that leaves its folder after the access hook permits it
    Given the access hook permits each name that starts with "user-a/"
    When the client calls <tool> with valid arguments and name "user-a/../user-b/x.pdf"
    Then the tool result has isError true and is {"status":400,"message":"Invalid file name"}
    And the storage API receives no request
    And the applicationToken callback receives no call

    Examples:
      | tool          |
      | upload_file   |
      | download_file |
      | delete_file   |

  @api @regression @positive
  Scenario: [214.11] Apply the prefix and filter arguments in the folder of the access hook
    Given tenant "acme" has the files "user-a/a.pdf", "user-a/2026/b.pdf", "user-a/2026/c.txt" and "user-b/user-a/2026/d.pdf"
    And the access hook returns {"allow":true,"prefix":"user-a/"}
    When the client calls list_files with prefix "user-a/2026" and filter ".pdf"
    Then the request URL ends with "/objects?filter=user-a%2F2026%2F"
    And the tool result has only the name "user-a/2026/b.pdf"

  @api @regression @edge-case
  Scenario: [214.12] Keep the page cursor when a page has names outside the folder
    Given the access hook returns {"allow":true,"prefix":"user-a/"}
    And the first list response has only the name "user-b/user-a/d.pdf", count 2, hasMore true and nextCursor "a+b"
    When the client calls list_files with limit 1, and then with limit 1 and cursor "a+b"
    Then the first tool result has no objects, count 0, hasMore true and nextCursor "a+b"
    And the second request URL ends with "/objects?limit=1&cursor=a%2Bb&filter=user-a%2F"

  @api @regression @positive
  Scenario: [214.13] Limit list_files to the prefix argument when there is no access hook
    Given the storage configuration has no access hook
    And tenant "acme" has the files "user-a/a.pdf" and "user-ab/c.pdf"
    When the client calls list_files with prefix "user-a"
    Then the tool result has only the name "user-a/a.pdf"

  @api @regression @negative
  Scenario Outline: [214.14] Reject a list_files prefix argument that is not a folder name
    When the client calls list_files with prefix <prefix>
    Then the tool result has isError true, status 400 and a message that names prefix
    And the storage API receives no request

    Examples:
      | prefix           |
      | 7                |
      | ""               |
      | "/"              |
      | "user-a/../b"    |
      | "user-a//b"      |

  @api @critical @negative @security
  Scenario Outline: [214.15] Stop startup when the tenant or the access hook is not valid
    Given an app with a storage configuration and <condition>
    When mountMcp runs
    Then it throws an error that has "<text>"

    Examples:
      | condition              | text   |
      | tenant ""              | tenant |
      | tenant "../x"          | tenant |
      | tenant null            | tenant |
      | access hook null       | access |
      | access hook "user-a/"  | access |

  @api @critical @negative @security
  Scenario Outline: [214.16] Do not call the access hook when an earlier check refuses the call
    Given the access hook returns {"allow":true}
    And the storage configuration has no tenant
    And the caller callback returns <caller>
    When the client calls list_files with <arguments>
    Then the tool result has isError true and is {"status":<status>,"message":"<message>"}
    And the access hook receives no call
    And the storage API receives no request

    Examples:
      | caller                                  | arguments    | status | message                                |
      | no tenant field and all grants          | no arguments | 403    | No storage access for this caller      |
      | tenant "acme" with each grant but list  | no arguments | 403    | Missing storage grant: list            |
      | tenant "acme" with all grants           | limit 0      | 400    | limit must be an integer from 1 to 1000 |

  @api @regression @positive
  Scenario Outline: [214.17] Create a file link in the tenant that the service supplies
    Given the storage configuration has the tenant "default"
    And the caller callback returns <caller>
    And tenant "default" has the file "invoice.pdf" with object id "object-1" and current version "2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d"
    When a client with "Bearer good" and X-Apso-Operator-Token "operator-session" calls create_file_link on "/mcp" with name "invoice.pdf"
    Then each storage API request path contains "/tenants/default/"
    And the list request has Authorization "ApsoApplication app-default"
    And the link request header "Authorization" is "Bearer operator-session"

    Examples:
      | caller                          |
      | tenant "acme" with all grants   |
      | no tenant field and all grants  |
