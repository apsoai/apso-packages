# Relation queries for the CLI TypeScript contract

Ordering through permitted many-to-one and one-to-one relations now works without selecting the relation. For example, `select=id&order=author(name).desc,id.asc` returns only post IDs. Every relation hop and ordering column must pass metadata and configured access checks. To-many ordering is refused.

Bare inner embeds change from HTTP 200 to HTTP 400. Replace `select=id,comments!inner(id)` with `select=id,comments!inner(id)&comments.likes=gt.5` to filter parents by matching comments. Use `select=id,comments(id)` to retain parents with no comments. An inner embed requires a supported top-level filter on its exact path. Root filters, filters on a different path, and logical groups alone do not qualify.

The current source manifests are `@apso/postgrest-request 1.2.0`, `@apso/crud-core 1.3.0`, `@apso/crud-request 1.0.4`, `@apso/crud-typeorm 1.5.0`, and `@apso/crud 1.5.0`. These version numbers do not claim published support for this change. apsoai/cli#373 requires a release containing this commit and compatible parser, core, and CRUD packages.

The automatic process in RELEASING.md assigns versions from conventional commits, including a major bump for this breaking change, and updates sibling dependency ranges in dependency order. No manual version bump or publication is performed here. Confirm the released package set contains this commit before CLI integration.
