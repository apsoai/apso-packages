## Unreleased

- Added the tools `upload_file`, `download_file`, `list_files` and `delete_file` for services with file storage. Provide a `McpStorage` under `MCP_STORAGE` or as the `storage` option of `mountMcp`. Each call uses the tenant and grants of the verified caller. Apps without a storage configuration are unchanged.
