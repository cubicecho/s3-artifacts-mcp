---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# Share links have no passwords

## Context and Problem Statement

A share link is a bearer URL. A password would add a second check, but a presigned URL
is checked by the bucket, which knows nothing of passwords.

## Considered Options

| Option | Why not |
|---|---|
| A permission (view or download) and an expiry, nothing more | Chosen |
| A password per link | Needs links that go through the app, which share links do not ([0005](0005-share-links-are-presigned-on-the-bucket.md)) |

## Decision Outcome

Chosen option: "A permission and an expiry", because a link signed for the bucket cannot
carry a password the bucket would check.

### Consequences

* Good, because a link opens with nothing but the URL, which is what an agent hands over.
* Bad, because anyone holding the URL opens the file until it expires.
* Revisit if links through the app are built: passwords are listed with them as "later".
