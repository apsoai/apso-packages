# PostgREST projection correction

Explicit PostgREST selections now omit unrequested hydration keys in root and nested responses. Restrictions and persisted fields still apply.

Candidate versions are `@apso/crud@1.5.0`, `@apso/crud-core@1.3.0`, `@apso/crud-request@1.0.4`, `@apso/crud-typeorm@1.5.0`. CLI integration requires a published `@apso/crud-typeorm` release containing this correction. The candidate versions do not identify an available release with the fix.

Publish all four CRUD packages together at the same release version under the repository procedure. The release version remains pending. Publication is outside this change.
