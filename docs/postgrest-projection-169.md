# PostgREST projection correction

Explicit PostgREST selections omit unrequested hydration keys in root and nested responses while preserving entity prototypes and computed properties on default and wildcard reads. Restrictions (`query.exclude`, `select: false`, `query.join[path].allow`, and `query.persist` precedence) still apply.

Root selection intent now travels on `parsed.rootSelect` (`'wildcard' | 'none' | undefined`) in `@apso/crud-core` rather than on raw `req.query.select`. `@apso/postgrest-request` no longer copies `query.select` onto `req.query`, while continuing to emit empty scalar selections (`select: []`) for nested embeds containing only embeds.

`@apso/crud-core`, `@apso/postgrest-request`, and `@apso/crud-typeorm` must be released and upgraded together. Mixed versions are incompatible:

- A newer `@apso/postgrest-request` omits `req.query.select`, so an older `@apso/crud-typeorm` treats embed-only selections (for example `select=author(name)`) as default reads and exposes root columns.
- An older `@apso/postgrest-request` omits `parsed.rootSelect`, so a newer `@apso/crud-typeorm` treats wildcard-plus-embed selections (for example `select=*,author(name)`) as embed-only and drops root columns.

Release versions and publication are handled separately through the repository release procedure and are outside this change.
