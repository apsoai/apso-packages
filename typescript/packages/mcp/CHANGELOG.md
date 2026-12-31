## Unreleased

- Extended `McpStorageAccess` so the access hook can return `prefixes: string[]` to limit `list_files` to one or more folders. When two or more folders remain and the caller sends no `prefix`, `list_files` applies the caller `filter` locally and does not send it to the platform. Returns status `500` when both `prefix` and `prefixes` exist, when `prefixes` is empty, `undefined`, or contains an invalid entry, or when `prefixes` is returned for a non-list operation. Single-prefix behavior is unchanged.
- Added the optional access hook `access` to `McpStorage`. It gets the claims, the operation and the file name of each file tool call, and can refuse the call or limit `list_files` to one folder. `create_file_link` does not call it.
- Added the optional `tenant` to `McpStorage`: one storage tenant for all callers. `caller` can then return no tenant.
- Added the optional argument `prefix` to `list_files`. It limits the list to one folder.
- Added the types `McpStorageAccess`, `McpStorageAccessRequest` and `McpStorageOperation`. The return type of `McpStorage.caller` now has an optional `tenant`, so code that calls `caller` directly must handle an absent tenant.

## 0.7.0

- Moved the tool `create_file_link` from the internal address (`/mcp/internal`) to `/mcp`. The platform session of the operator now comes from the `X-Apso-Operator-Token` header, and the tenant comes from the user token. Operators must send a user token and the `X-Apso-Operator-Token` header to `/mcp`. The tool list has the tool only when the request has the header. An app with no `MCP_AUTH` does not serve the tool, because it has no `/mcp`.
- `@apso/mcp` removes the `X-Apso-Operator-Token` header from each request before it calls `verify` or a route. The CORS allowed headers include it.
- Added a limit of 1 MiB for each file to `upload_file` and `download_file`. A larger file returns status 413. Before, an upload had a limit of approximately 3 MB.

## 0.6.0

- Added the tools `upload_file`, `download_file`, `list_files` and `delete_file` for services with file storage. Provide a `McpStorage` under `MCP_STORAGE` or as the `storage` option of `mountMcp`. Each call uses the tenant and grants of the verified caller. Apps without a storage configuration are unchanged.
- Added the tool `create_file_link` on the internal address (`/mcp/internal`) for services with file storage. It sends the Bearer credential of the operator to the platform link route, which authorizes each link. An internal address with `authorization` in `ignoredHeaders` does not serve the tool.
