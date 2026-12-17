---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# Share links are presigned URLs on the bucket itself

## Context and Problem Statement

The goal ends with an agent handing its user a link that opens the file. The link could
point at the app, which would check it on every request, or at the bucket, signed so the
bucket checks it.

## Considered Options

| Option | Why not |
|---|---|
| A presigned GET on the bucket's `public_endpoint` | Chosen |
| A link through the app | The app would be in the path of every open; kept as a "later" option for instant revocation, longer links and counts |

## Decision Outcome

Chosen option: "A presigned GET on the bucket's `public_endpoint`", because the browser
fetches straight from the bucket and the app is not in the path: a link opens while the
app is down. The bucket, not this database, decides whether a link opens.

### Consequences

* Good, because opening a link costs the server nothing, and needs no CORS.
* Bad, because a link lasts at most 7 days (SigV4's limit), with no "never".
* Bad, because one link cannot be revoked alone: revoking means the object leaves its key
  (a re-key or a move), which kills every link to the document.
* Bad, because rotating a bucket's access key kills every link signed with it.
* Revisit if instant revocation, links past 7 days or download counts are needed.
