---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# The repo is Engrafo's `app/`, `server/`, `db/` workspaces

## Context and Problem Statement

`cubicecho_backend` picks a layout by an archetype test, and a one-user service would
get the single-operator layout. This project has one user in v1, but it is a copy of
Engrafo, and more accounts may come.

## Considered Options

| Option | Why not |
|---|---|
| Engrafo's layout: `app/`, `server/`, `db/` npm workspaces, Postgres, PGlite in tests | Chosen |
| The single-operator layout `cubicecho_backend` would choose | The repo would need restructuring when it grows a second user, and it would stop matching Engrafo |

## Decision Outcome

Chosen option: "Engrafo's layout", because the repo should not need restructuring when it
grows a second account, and keeping Engrafo's shape keeps its shell easy to compare and
port. This is a deliberate departure from `cubicecho_backend`.

### Consequences

* Good, because code and fixes move between Engrafo and this repo without reshaping.
* Bad, because the layout is heavier than one user needs.
* Revisit if the project is split from Engrafo's shell for good.
