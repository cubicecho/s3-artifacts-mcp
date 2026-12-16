---
status: accepted
date: 2026-11-30
decision-makers: the owner
---

# The Postgres data volume keeps its name across major versions

## Context and Problem Statement

Postgres 18 is required (for `uuidv7()`), and the 18 image refuses a 17 data directory.
Renaming the volume would let 18 start cleanly, but on an empty database.

## Considered Options

| Option | Why not |
|---|---|
| Keep the volume's name; the README walks a dump and restore | Chosen |
| A new volume name for 18 | Boots an empty instance with no owner, which the first visitor to set it up would own |

## Decision Outcome

Chosen option: "Keep the volume's name", because an instance that refuses to start is
safe, and one that starts empty is not. The volume mounts at `/var/lib/postgresql`. Do
the same at the next major.

### Consequences

* Good, because an upgrade that skips the dump fails loudly instead of losing the owner.
* Bad, because each major upgrade needs a manual dump and restore.
* Revisit if Postgres gains in-place upgrades in its image.
