---
status: accepted
date: 2026-11-30
decision-makers: the owner
---

# Moving a document to another bucket is a background job with a row

## Context and Problem Statement

A move copies every byte from one bucket to another, possibly across accounts and
providers, which can take longer than a request. A server that dies part way must know
which object to delete.

## Considered Options

| Option | Why not |
|---|---|
| A `document_moves` row made before the first byte, the work in the background, the app polling `Document.move` | Chosen |
| Move inside the mutation | Long moves outlive the request, and a crash leaves an orphan nobody knows about |
| Server-side copy between buckets | Works only within one account and provider |

## Decision Outcome

Chosen option: "A background job with a row", because the row names both objects, so
recovery at boot and on a timer can always finish or undo a move. Bytes stream through
the server and must match the document's size and sha256. The order is the re-key's:
copy, switch the row, delete the old object, and go back if that delete is refused.

### Consequences

* Good, because a restart never leaves a document pointing at a half-copied object.
* Bad, because a failed move stays visible until the owner dismisses or retries it.
* Bad, because there is no MCP tool for it: an endpoint never learns about another bucket.
* Revisit if moves need to be scheduled or batched.
