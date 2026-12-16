---
status: accepted
date: 2026-11-20
decision-makers: the owner
---

# The runtime image installs with `--omit=dev --omit=optional`

## Context and Problem Statement

better-auth and drizzle-orm name vitest, vite, drizzle-kit, Playwright, PGlite and jsdom
as optional peers. npm marks those `devOptional` and keeps them unless both kinds are
omitted: with `--omit=dev` alone the image was 818 MB on disk (164 MB compressed).

## Considered Options

| Option | Why not |
|---|---|
| `--omit=dev --omit=optional`, and copy nodemailer in | Chosen |
| `--omit=dev` alone | 818 MB on disk instead of 513 MB; the difference is build and test tools |

## Decision Outcome

Chosen option: "`--omit=dev --omit=optional`", because it took the image to 513 MB on
disk (101 MB compressed). The only optional-only packages in the lockfile are build tools'
platform binaries, and nodemailer, which the `Dockerfile` copies in.

### Consequences

* Good, because the image carries no build tools.
* Bad, because a runtime dependency that needs an optional package loses it: check the
  lockfile before adding one, and `docker run --rm --entrypoint ls <image> node_modules`
  after.
* Revisit if npm stops keeping `devOptional` packages.
