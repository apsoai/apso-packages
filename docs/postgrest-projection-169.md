# PostgREST projection correction

Explicit PostgREST selections now omit unrequested hydration keys in root and nested responses. Restrictions and persisted fields still apply.

Candidate versions are `@apso/crud@1.5.0`, `@apso/crud-core@1.3.0`, `@apso/crud-request@1.0.4`, `@apso/crud-typeorm@1.5.0`. The `@apso/postgrest-request` candidate manifest declares version `1.2.0`. CLI integration requires published releases of both `@apso/crud-typeorm` and `@apso/postgrest-request` containing this correction. The parser must preserve the raw root selection and empty scalar selections for nested embeds, which the service uses to remove unrequested columns. Updating only `@apso/crud-typeorm` while retaining an older parser leaves embed-only projections incomplete. The candidate versions do not identify available releases containing these fixes.

Publish all four CRUD packages together at the same release version under the repository procedure. The release version remains pending. Publication is outside this change.
