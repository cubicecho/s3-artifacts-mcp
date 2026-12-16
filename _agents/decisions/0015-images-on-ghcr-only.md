---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# Images are published to GHCR, and nowhere else

## Context and Problem Statement

`cubicecho_backend`'s deploy rule makes Docker Hub the primary registry, and Engrafo
publishes there. Every compose file and the README name one image, and self-hosters paste
the quickstart compose file as it is.

## Considered Options

| Option | Why not |
|---|---|
| `ghcr.io/cubicecho/s3-artifacts-mcp` only | Chosen |
| Docker Hub, as `cubicecho_backend` and Engrafo | Another account and login in the release |

## Decision Outcome

Chosen option: "GHCR only", because the code, the releases and the image then live in one
place. The release workflow has no Docker Hub login or push. This overrides
`cubicecho_backend` → `deploy.md`.

### Consequences

* Good, because the release needs only the repo's own token.
* Bad, because the image is not where Docker Hub users search.
* Revisit if users ask for a Docker Hub image.
