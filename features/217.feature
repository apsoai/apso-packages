@issue-217
Feature: Multiple permitted folders for list_files in @apso/mcp
  As a developer of a storage-enabled service
  I want the access hook to return prefixes for list_files
  So that a caller can list files across two or more permitted folders

  Background:
    Given an app with mountMcp and a stub storage API on 127.0.0.1 that records each request and stores the uploaded bytes
    And the storage configuration has the baseURL of the stub with the base path "/api/", and scope paths in the steps start after "/api"
    And that configuration has workspace "1", service "2", environment "staging" and bucket "5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f"
    And the applicationToken callback returns "app-acme" for tenant "acme" and "app-default" for tenant "default"
    And McpAuth.verify accepts "Bearer good" as sub "user-a" and tenant "acme" with the grants "upload", "write", "list", "download" and "remove"
    And "the client" in the steps is an MCP client with "Bearer good"

  @api @smoke @positive
  Scenario: [217.1] List files from two permitted folders and exclude a third folder
    Given tenant "acme" has the files "user-a/a.pdf", "org-1/b.pdf" and "other/c.pdf"
    And the access hook returns {"allow":true,"prefixes":["user-a/","org-1/"]}
    When the client calls list_files with no arguments
    Then the storage API receives 1 request
    And the request URL ends with "/objects"
    And the tool result has isError false
    And the tool result has only the names "user-a/a.pdf" and "org-1/b.pdf"
    And the tool result has count 2

  @api @critical @positive @security
  Scenario: [217.2] Apply folder rules to each prefixes entry to exclude sibling folders
    Given tenant "acme" has the files "user-a/a.pdf", "org-1/b.pdf", "user-ab/c.pdf", "org-10/d.pdf" and "other/user-a/e.pdf"
    And the access hook returns {"allow":true,"prefixes":["user-a","org-1"]}
    When the client calls list_files with no arguments
    Then the storage API receives 1 request
    And the request URL ends with "/objects"
    And the tool result has only the names "user-a/a.pdf" and "org-1/b.pdf"
    And the tool result has count 2

  @api @critical @positive @security
  Scenario: [217.3] List one caller prefix inside one of the permitted folders
    Given tenant "acme" has the files "user-a/a.pdf", "org-1/2026/b.pdf", "org-1/2026/c.txt" and "other/org-1/2026/d.pdf"
    And the access hook returns {"allow":true,"prefixes":["user-a/","org-1/"]}
    When the client calls list_files with prefix "org-1/2026" and filter ".pdf"
    Then the storage API receives 1 request
    And the request URL ends with "/objects?filter=org-1%2F2026%2F"
    And the tool result has only the name "org-1/2026/b.pdf"
    And the tool result has count 1

  @api @critical @negative @security
  Scenario Outline: [217.4] Refuse a caller prefix outside all permitted folders
    Given the access hook returns {"allow":true,"prefixes":["user-a/","org-1/"]}
    When the client calls list_files with prefix "<prefix>"
    Then the tool result has isError true and is {"status":403,"message":"prefix must be in one of the folders user-a/, org-1/"}
    And the storage API receives no request
    And the applicationToken callback receives no call

    Examples:
      | prefix         |
      | user-b/        |
      | user-ab        |
      | org-10/        |
      | other/user-a/  |

  @api @critical @negative @security
  Scenario Outline: [217.5] Reject an access decision with both prefix and prefixes
    Given the access hook returns <decision>
    When the client calls list_files with no arguments
    Then the tool result has isError true and is {"status":500,"message":"Storage request failed"}
    And the storage API receives no request
    And the applicationToken callback receives no call

    Examples:
      | decision                                                     |
      | {"allow":true,"prefix":"user-a/","prefixes":["org-1/"]}      |
      | {"allow":true,"prefix":undefined,"prefixes":["org-1/"]}      |
      | {"allow":true,"prefix":"user-a/","prefixes":undefined}       |

  @api @critical @negative @security
  Scenario: [217.6] Reject an access decision with an empty prefixes array
    Given the access hook returns {"allow":true,"prefixes":[]}
    When the client calls list_files with no arguments
    Then the tool result has isError true and is {"status":500,"message":"Storage request failed"}
    And the storage API receives no request
    And the applicationToken callback receives no call

  @api @critical @negative @security
  Scenario Outline: [217.7] Reject an access decision with invalid prefixes
    Given the access hook returns allow true and prefixes <prefixes>
    When the client calls list_files with no arguments
    Then the tool result has isError true and is {"status":500,"message":"Storage request failed"}
    And the storage API receives no request
    And the applicationToken callback receives no call

    Examples:
      | prefixes                      |
      | "user-a/"                     |
      | null                          |
      | ["user-a/",7]                 |
      | ["user-a/",""]                |
      | ["user-a/","/"]               |
      | ["user-a/","user-b/../user-c"]|
      | ["user-a/","user-b//c"]       |
      | ["user-a/",undefined]         |
      | a sparse array of length 2    |

  @api @critical @negative @security
  Scenario: [217.8] Reject an access decision with prefixes set to undefined
    Given the access hook returns allow true and the key prefixes with the value undefined
    When the client calls list_files with no arguments
    Then the tool result has isError true and is {"status":500,"message":"Storage request failed"}
    And the storage API receives no request
    And the applicationToken callback receives no call

  @api @critical @negative @security
  Scenario Outline: [217.9] Reject an access decision with prefixes for non-list operations
    Given the access hook returns {"allow":true,"prefixes":["user-a/"]}
    When the client calls <tool> with valid arguments
    Then the tool result has isError true and is {"status":500,"message":"Storage request failed"}
    And the storage API receives no request
    And the applicationToken callback receives no call

    Examples:
      | tool          |
      | upload_file   |
      | download_file |
      | delete_file   |

  @api @regression @positive @security
  Scenario: [217.10] Send one platform list request without caller filter and filter permitted pages locally
    Given the access hook returns {"allow":true,"prefixes":["user-a/","org-1/"]}
    And the storage list response has the names "user-a/report.pdf", "org-1/report.pdf", "user-a/notes.txt" and "other/report.pdf", count 4, hasMore true and nextCursor "c2"
    When the client calls list_files with limit 10, cursor "a+b" and filter "report"
    Then the storage API receives 1 request
    And the request URL ends with "/objects?limit=10&cursor=a%2Bb"
    And the tool result has isError false
    And the tool result has only the names "user-a/report.pdf" and "org-1/report.pdf"
    And the tool result has count 2, hasMore true and nextCursor "c2"

  @api @regression @edge-case
  Scenario: [217.11] Keep hasMore and nextCursor with count 0 when a page has only files outside the permitted folders
    Given the access hook returns {"allow":true,"prefixes":["user-a/","org-1/"]}
    And the first list response has only the name "other/c.pdf", count 2, hasMore true and nextCursor "a+b"
    When the client calls list_files with limit 1, and then with limit 1 and cursor "a+b"
    Then the first tool result has no objects, count 0, hasMore true and nextCursor "a+b"
    And the second request URL ends with "/objects?limit=1&cursor=a%2Bb"

  @api @regression @positive
  Scenario: [217.12] Keep single prefix behavior unchanged
    Given tenant "acme" has the files "user-a/a.pdf" and "user-ab/c.pdf"
    And the access hook returns {"allow":true,"prefix":"user-a/"}
    When the client calls list_files with no arguments
    Then the request URL ends with "/objects?filter=user-a%2F"
    And the tool result has only the name "user-a/a.pdf"
    When the client calls list_files with prefix "user-b/"
    Then the tool result has isError true and is {"status":403,"message":"prefix must be in the folder user-a/"}

  @api @regression @edge-case
  Scenario Outline: [217.13] Deduplicate and collapse prefixes that resolve to one folder and use the single-folder filter
    Given tenant "acme" has the files "user-a/a.pdf", "user-a/2026/b.pdf" and "user-ab/c.pdf"
    And the access hook returns {"allow":true,"prefixes":<prefixes>}
    When the client calls list_files with no arguments
    Then the storage API receives 1 request
    And the request URL ends with "/objects?filter=user-a%2F"
    And the tool result has only the names "user-a/a.pdf" and "user-a/2026/b.pdf"
    And the tool result has count 2

    Examples:
      | prefixes                    |
      | ["user-a/"]                 |
      | ["user-a","user-a/"]        |
      | ["user-a/","user-a/2026/"]  |

  @api @critical @negative @security
  Scenario Outline: [217.14] Refuse a caller prefix that is a parent of permitted folders
    Given the access hook returns {"allow":true,"prefixes":["org/a/","org/b/"]}
    When the client calls list_files with prefix "<prefix>"
    Then the tool result has isError true and is {"status":403,"message":"prefix must be in one of the folders org/a/, org/b/"}
    And the storage API receives no request
    And the applicationToken callback receives no call

    Examples:
      | prefix |
      | org    |
      | org/   |

  @api @critical @negative @security
  Scenario: [217.15] Return the refusal message when allow is false and prefixes is present
    Given the access hook returns {"allow":false,"message":"Use your own folder","prefixes":["user-a/"]}
    When the client calls list_files with no arguments
    Then the tool result has isError true and is {"status":403,"message":"Use your own folder"}
    And the storage API receives no request
    And the applicationToken callback receives no call

  @api @critical @negative @security
  Scenario: [217.16] Refuse a caller prefix outside a single-entry prefixes array with the single-folder message
    Given the access hook returns {"allow":true,"prefixes":["user-a/"]}
    When the client calls list_files with prefix "user-b/"
    Then the tool result has isError true and is {"status":403,"message":"prefix must be in the folder user-a/"}
    And the storage API receives no request
    And the applicationToken callback receives no call

  @api @critical @negative @security
  Scenario: [217.17] Do not let caller filter probe unpermitted folders through hasMore or nextCursor
    Given tenant "acme" has the files "other/secret-deal.pdf" and "other/secret-draft.pdf"
    And the access hook returns {"allow":true,"prefixes":["user-a/","org-1/"]}
    And the storage stub filters by the filter query parameter and paginates with limit and cursor
    When the client calls list_files with limit 1 and filter "other/secret-"
    And the client calls list_files with limit 1 and filter "other/nonexistent-"
    Then the two request URLs both end with "/objects?limit=1"
    And both tool results have no objects, count 0, hasMore true and the same nextCursor
