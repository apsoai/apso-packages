@issue-201
Feature: File storage through the existing @apso/sdk client
  As a developer of an Apso application
  I want apso.storage.from(bucket) on the client from createClient
  So that my browser or Node code can upload, list, download, link and remove files with the active user session

  Background:
    Given a client from createClient with baseURL "https://example.org/api" and an accessToken function that returns "session"
    And the storage path "/workspaces/1/services/2/environments/development/tenants/acme/storage" with bucket "invoices" mapped to "5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f"
    And a stub global fetch that records each request and returns contract responses from docs/storage-api-contract.md
    And the file "invoice.pdf" has object id "7d4e2b9a-1c3f-4a5b-8c6d-9e0f1a2b3c4d" and current version "2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d"

  @api @smoke @positive
  Scenario: [201.1] Upload a file to a bucket with the active user session
    When I call apso.storage.from("invoices").upload("invoice.pdf", a File of bytes [0, 255, 128] with type "application/pdf")
    Then fetch receives 1 POST to "<scope>/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/objects?name=invoice.pdf"
    And the request header "Authorization" is "ApsoApplication session"
    And the request headers "X-File-Size" is "3", "X-File-Content-Type" is "application/pdf" and "X-Upload-Attempt-Id" is a UUID
    And the request body is the bytes [0, 255, 128]
    And the call returns object with id "7d4e2b9a-1c3f-4a5b-8c6d-9e0f1a2b3c4d" and versionId "2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d"

  @api @critical @positive
  Scenario: [201.2] List the files in a bucket page by page
    Given the first list response has hasMore true and nextCursor "a+b"
    When I call list({ limit: 1 }) and then list({ limit: 1, cursor: "a+b" })
    Then the first request URL ends with "/objects?limit=1"
    And the second request URL ends with "/objects?limit=1&cursor=a%2Bb"
    And each call returns typed objects, count, hasMore and nextCursor

  @api @critical @positive
  Scenario: [201.3] Download a file and get the same bytes in Node
    Given the download response body is the bytes [0, 255, 128] with Content-Length "3"
    When I call download("invoice.pdf") in the Node test runtime, where window is undefined
    Then fetch receives a GET to "<scope>/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/objects/7d4e2b9a-1c3f-4a5b-8c6d-9e0f1a2b3c4d/versions/2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d/download"
    And the call returns an ArrayBuffer equal to the bytes [0, 255, 128]

  @api @critical @positive
  Scenario: [201.4] Upload and download the same bytes in a browser runtime
    Given globalThis.window is defined and the upload input is a Blob of bytes [0, 255, 128]
    When I call upload("invoice.pdf", the Blob) and then download("invoice.pdf")
    Then the upload request body has the bytes [0, 255, 128]
    And the download returns an ArrayBuffer equal to the bytes [0, 255, 128]

  @api @critical @negative
  Scenario: [201.5] Reject an incomplete download
    Given the download response body is the bytes [1] with Content-Length "2"
    When I call download("invoice.pdf")
    Then the call throws StorageError with status 0 and message "Incomplete download"

  @api @critical @positive
  Scenario: [201.6] Download a selected version of a file
    When I call download("invoice.pdf", { version: "9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f" })
    Then the download request URL ends with "/versions/9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f/download"

  @api @critical @positive
  Scenario: [201.7] List the versions of a file page by page
    When I call listVersions("invoice.pdf", { limit: 2, cursor: "x" })
    Then the versions request URL ends with "/objects/7d4e2b9a-1c3f-4a5b-8c6d-9e0f1a2b3c4d/versions?limit=2&cursor=x"
    And the call returns typed versions, count, hasMore and nextCursor

  @api @critical @positive
  Scenario: [201.8] Create a signed URL that expires after 3600 seconds
    Given the storage config has a linkAccessToken function that returns "operator"
    When I call createSignedUrl("invoice.pdf", 3600)
    Then fetch receives a POST to "<scope>/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/objects/7d4e2b9a-1c3f-4a5b-8c6d-9e0f1a2b3c4d/links"
    And the request body is {"version":"2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d","expiresIn":3600}
    And the request header "Authorization" is "Bearer operator"
    And the call returns url "https://example.org/storage/links/opaque" and expiresIn 3600

  @api @critical @positive
  Scenario: [201.9] Remove a list of files and get one result for each file
    When I call remove(["invoice.pdf"])
    Then fetch receives a POST to "<scope>/buckets/5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f/batch"
    And the request body entries are [{"operation":"remove","objectId":"7d4e2b9a-1c3f-4a5b-8c6d-9e0f1a2b3c4d","version":"2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d"}]
    And the call returns 1 result with index 0, success true and status 200

  @api @critical @negative
  Scenario: [201.10] Return a per-file error when one file in a remove batch fails
    Given the batch response for "invoice.pdf" has success false and status 403
    When I call remove(["../bad", "missing.pdf", "invoice.pdf"])
    Then the call resolves with 3 results
    And the results have index and status [0, 400], [1, 404] and [2, 403] in input order

  @api @critical @negative
  Scenario: [201.11] Return an authentication error when the session is expired
    Given the accessToken function returns "first" and then "second"
    And the second response status is 401 with message "expired"
    When I call remove(["invoice.pdf"])
    Then the call throws ApsoAuthError with status 401
    And the requests send "ApsoApplication first" and then "ApsoApplication second"
    And fetch receives no more requests

  @api @critical @negative
  Scenario: [201.12] Return an access error when the server denies the bucket
    Given the response status is 403 with message "Storage operation denied"
    When I call list()
    Then the call throws ApsoAuthError with status 403 and message "Storage operation denied"

  @api @critical @negative
  Scenario: [201.13] Reject an invalid file name
    When I call upload("../invoice.pdf", the bytes [1])
    Then the call throws StorageError with status 400 and message "Invalid file name"
    And fetch receives no request

  @api @regression @negative
  Scenario: [201.14] Return a quota error when the upload exceeds the quota
    Given the upload response status is 409 with code "STORAGE_CAPACITY_EXCEEDED" and recoveryAction "retry_when_capacity_available"
    When I call upload("invoice.pdf", the bytes [1])
    Then the call throws StorageError with status 409, code "STORAGE_CAPACITY_EXCEEDED" and recoveryAction "retry_when_capacity_available"
    And the error has the attemptId of the upload request

  @api @regression @negative
  Scenario: [201.15] Return a size error when the file is too large
    Given the client has retry true and the upload response status is 413 with message "File too large"
    When I call upload("invoice.pdf", the bytes [1])
    Then the call throws StorageError with status 413
    And fetch receives 1 request

  @api @critical @edge-case
  Scenario: [201.16] Do not replay an upload after an interrupted transfer
    Given the client has retry true and the stub fetch rejects with TypeError "offline"
    When I call upload("invoice.pdf", the bytes [1])
    Then the call throws StorageError with status 0 and an attemptId that is a UUID
    And fetch receives 1 request
    When I call upload("invoice.pdf", the bytes [1], { attemptId: that attemptId })
    Then the request header "X-Upload-Attempt-Id" is that attemptId

  @api @critical @security
  Scenario: [201.17] Send no provider key or administrator token in a storage request
    Given a client from createClient with apiKey "server-secret", accessToken "session" and the same storage config
    When I call upload, list, download and remove on bucket "invoices"
    Then no storage request has the header "x-api-key"
    And each storage request has Authorization "ApsoApplication session"
    And each storage request has credentials "omit" and redirect "error"

  @api @regression @positive
  Scenario: [201.18] Keep the entity and query APIs unchanged when storage is added
    When I run "npm test -w @apso/sdk" in "typescript"
    Then __tests__/apsoClient.test.ts, __tests__/auth.test.ts and __tests__/postgrest.test.ts pass with no change to their files
    And createClient with no storage config and no accessToken returns the same cached client for the same baseURL and apiKey

  @api @regression @positive
  Scenario: [201.19] Export the storage types from the package entry point
    When a test imports StorageClient, StorageBucket, StorageError and ApsoAuthError from "../src"
    Then each import is defined
    And "npm run build -w @apso/sdk" writes "dist/storage.d.ts" and "dist/index.d.ts" re-exports it

  @api @regression @positive
  Scenario: [201.20] Compile and run the browser usage example from the issue
    Given __tests__/storage-example.ts has the 6 lines of the issue example on a client from createClient
    When ts-jest compiles and runs that example against the stub fetch
    Then the test has no type error
    And the stub fetch receives the upload, list, download, link and batch remove requests in that order

  @api @critical @edge-case
  Scenario: [201.21] Resolve a file name only by an exact match across filtered pages
    Given the first list response for filter "invoice.pdf" has only "invoice.pdf.old", hasMore true and nextCursor "a+b"
    And the second list response has "invoice.pdf"
    When I call download("invoice.pdf")
    Then the second list request URL has "filter=invoice.pdf" and "cursor=a%2Bb"
    And the download request URL has the object id "7d4e2b9a-1c3f-4a5b-8c6d-9e0f1a2b3c4d"
    When the list responses have no exact match for "missing.pdf" and hasMore false
    Then download("missing.pdf") throws StorageError with status 404 and message "File not found"
    When the list request returns status 403
    Then download("invoice.pdf") throws ApsoAuthError with status 403 and fetch receives no download request

  @api @critical @edge-case
  Scenario: [201.22] Remove all versions, an empty list and more than 16 files
    When I call remove([{ name: "invoice.pdf", version: "all" }])
    Then the batch entries are [{"operation":"remove","objectId":"7d4e2b9a-1c3f-4a5b-8c6d-9e0f1a2b3c4d","version":"all"}]
    When I call remove([])
    Then the call resolves with []
    And fetch receives no request
    When I call remove with 17 names that each resolve
    Then fetch receives 2 batch requests with 16 and 1 entries
    When the first batch succeeds and the second batch request returns status 503
    Then the call throws StorageError with status 503
    And fetch receives no third batch request

  @api @critical @negative
  Scenario: [201.23] Send a link request and a batch remove request only once when they fail
    Given the client has retry true
    When the link request returns status 503
    Then createSignedUrl("invoice.pdf", 3600) throws StorageError with status 503
    And fetch receives 1 link request
    When the batch request rejects with TypeError "offline"
    Then remove(["invoice.pdf"]) throws StorageError with status 0
    And fetch receives 1 batch request

  @api @critical @security
  Scenario: [201.24] Refuse a link from a client that has no platform user session
    Given the storage config has no linkAccessToken
    When I call createSignedUrl("invoice.pdf", 3600)
    Then the call throws ApsoAuthError with status 401
    And fetch receives no link request
    And no storage request has Authorization "ApsoApplication session" on the links route
    And no request except the link request has an Authorization header that starts with "Bearer "

  @api @regression @edge-case
  Scenario: [201.25] Send no request when the caller aborts a download
    Given an AbortController that is aborted before the call
    When I call download("invoice.pdf", { signal })
    Then the call throws StorageError with status 0 and message "Storage request aborted"
    And fetch receives no request
    When the signal aborts after the first list request of the name lookup
    Then fetch receives no download request
