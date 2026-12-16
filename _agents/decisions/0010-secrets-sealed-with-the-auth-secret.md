---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# Bucket secrets and share URLs are encrypted with a key from `BETTER_AUTH_SECRET`

## Context and Problem Statement

The database holds each bucket's secret access key and every share link's URL, which is
a bearer credential. Engrafo stores its vision key in plaintext.

## Considered Options

| Option | Why not |
|---|---|
| AES-256-GCM, key derived from `BETTER_AUTH_SECRET` by HKDF, a purpose bound in as AAD | Chosen |
| Plaintext, as Engrafo stores its vision key | A database dump would hand out every bucket and every live link |

## Decision Outcome

Chosen option: "Seal with a key derived from `BETTER_AUTH_SECRET`", because a leaked dump then
reveals neither, and the self-hoster keeps no second key. Sealed values are never returned in full;
the columns are excluded from the GraphQL schema.

### Consequences

* Good, because a database dump on its own gives away no bucket and no link.
* Bad, because rotating `BETTER_AUTH_SECRET` makes every stored secret unreadable: each
  bucket shows `secretReadable: false` and asks for its secret again, and old share URLs
  read as null.
* Revisit if secrets must survive a rotation of the auth secret.
