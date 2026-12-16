---
status: accepted
date: 2026-11-20
decision-makers: the owner
---

# CI's integration job runs against the dev RustFS and fails if anything skipped

## Context and Problem Statement

The integration suites skip themselves without `S3AM_IT_ENDPOINT`, so a developer
without a bucket can run `npm test`. In CI a skipped suite passes, so a missing variable,
a renamed file or a stray `.skip` would turn the job green without testing anything.

## Considered Options

| Option | Why not |
|---|---|
| Start `docker-compose.dev.yml`'s RustFS; read Vitest's JSON report and require every `*.integration.test.ts` file in git to have run, every test passed, none skipped or todo | Chosen |
| A CI service container for RustFS | CI would test against something other than what `npm run db:up` gives a developer |
| A "required" flag the tests read | Each test would need to read it; the count catches every cause at once |

## Decision Outcome

Chosen option: "The dev RustFS, and a count of what ran", because CI then tests what a
developer has, with the same credentials, and nothing can skip silently. A new
integration file only has to match the name.

### Consequences

* Good, because the acceptance test against a real bucket cannot quietly stop running.
* Bad, because a test that only makes sense sometimes cannot be skipped in CI.
* Revisit if an integration test needs a bucket CI cannot start.
