---
status: accepted
date: 2026-12-23
decision-makers: the owner
---

# A document has a permanent link, streamed through the server

## Context and Problem Statement

A presigned share link ([0005](0005-share-links-are-presigned-on-the-bucket.md)) lasts 7
days at most and changes with every signing. An artifact needs an address that stays the
same for as long as the document exists.

## Considered Options

| Option | Why not |
|---|---|
| `/a/:id`, streamed from the bucket through the server, beside the presigned links | Chosen |
| Presigned share links alone | None of them outlives 7 days |

## Decision Outcome

Chosen option: "`/a/:id`, streamed through the server", because its address never expires
and a change to the document shows on the next load. The page is answered by
`server/src/documents/artifact.ts::createArtifactRouter`, on the content host
([0024](0024-artifact-pages-on-their-own-host.md)). Presigned share links stay as 0005
says, as links to the raw file. It is decision D-D in the artifact issues.

### Consequences

* Good, because a link handed over once keeps opening.
* Bad, because the page opens for anyone who has the document's id, until visibility
  ([#46](https://github.com/cubicecho/s3-artifacts-mcp/issues/46)) decides who may read it.
* Bad, because the traffic of anonymous readers passes through the server, and a page
  doesn't open while the server is down.
