---
status: accepted
date: 2026-12-22
decision-makers: the owner
---

# Artifact pages are served from one content host, separate from the app's

## Context and Problem Statement

An artifact page (`/a/…`) is HTML an agent wrote. On the app's origin its script could
read the owner's session.

## Considered Options

| Option | Why not |
|---|---|
| One content host for every artifact page, named by `ARTIFACT_ORIGIN`, where nothing else answers | Chosen |
| Serve the pages on the app's origin | A page's script could read the owner's session |

## Decision Outcome

Chosen option: "One content host", because it keeps the pages off the origin that holds the
session. `/a/*` answers only there, and nothing else does
(`server/src/http/artifacts.ts::mountArtifacts`). It is decision D-A in the artifact issues.

### Consequences

* Good, because a page an agent wrote never runs on the app's origin.
* Bad, because the owner has to point a second address at the server. With `ARTIFACT_ORIGIN`
  unset both share the app's origin, for local development, and the server warns at start.
