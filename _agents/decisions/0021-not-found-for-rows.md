---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# A row that is not the caller's answers `NOT_FOUND`, never `FORBIDDEN`

## Context and Problem Statement

A caller asking for a row that exists but is not theirs could be told so. That answer
tells them the row exists.

## Considered Options

| Option | Why not |
|---|---|
| `NOT_FOUND` for a row that does not exist, is not the caller's, or has an id that is not a UUID; `FORBIDDEN` only for instance-level refusals | Chosen |
| `FORBIDDEN` for another caller's row | Reveals which ids exist |

## Decision Outcome

Chosen option: "`NOT_FOUND` for rows", because a caller learns nothing about rows that are
not theirs. `FORBIDDEN` stays for refusals with no row to hide: the owner gate, setting up
without the code, and pairing SSO as anyone but the owner. MCP follows the same rule: a
bucket outside a key's reach answers the 404 of an unknown slug, and a document elsewhere
`NO_SUCH_DOCUMENT`.

### Consequences

* Good, because ids cannot be probed.
* Bad, because a genuine permission mistake reads as "not found".
* Revisit if more accounts share rows, where "not yours" may need its own answer.
