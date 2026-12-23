---
status: accepted
date: 2026-12-23
decision-makers: the owner
---

# A document is shared or not, with no levels between

## Context and Problem Statement

A document's artifact page (`/a/:id`) is a permanent address that needs no sign-in, so
something has to say which documents open there.

## Considered Options

| Option | Why not |
|---|---|
| One switch: shared, or not | Chosen |
| Private, link and public levels, with a token in the link | Replaced by the switch. Finer-grained public sharing comes later |

## Decision Outcome

Chosen option: "One switch". Shared, anyone who can reach the server opens the document;
not shared, the page is the same 404 as an unknown id. The column is `documents.shared`,
false by default, and `setDocumentShared` changes it. It is decision D-C in the artifact
issues. Presigned share links ([0005](0005-share-links-are-presigned-on-the-bucket.md))
stay as they are.

### Consequences

* Good, because unsharing holds from the next request, which a presigned link cannot do.
* Good, because sharing again reopens the same address.
* Bad, because the address cannot be changed: whoever has it can open the document
  whenever it is shared again.
* Bad, because a shared document has no expiry, so it stays open until it is unshared.
