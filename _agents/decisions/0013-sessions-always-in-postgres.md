---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# Sessions are always kept in Postgres

## Context and Problem Statement

Engrafo chooses its session store with `SESSION_STORE`, which includes an in-memory
store. A memory store is fast and convenient for tests, but a restart signs everyone out.

## Considered Options

| Option | Why not |
|---|---|
| Sessions in Postgres, always | Chosen |
| `SESSION_STORE`, with an in-memory option, as Engrafo | A restart signs the owner out, and the setting is one more env var |

## Decision Outcome

Chosen option: "Sessions in Postgres, always", because a restart then signs nobody out and
there is one less thing to configure. Tests run on PGlite, so they need no memory store
either.

### Consequences

* Good, because an upgrade or a crash keeps the owner signed in.
* Bad, because every session check is a database read.
* Revisit if that read becomes a measured cost.
