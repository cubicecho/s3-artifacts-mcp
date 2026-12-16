---
status: accepted
date: 2026-11-30
decision-makers: the owner
---

# There is no move from the old `oidc_settings` table

## Context and Problem Statement

Before 1.6.0 one provider was kept in `oidc_settings` and signed in through genericOAuth.
1.6.0 moved it into `sso_providers` at boot. Keeping that move forever means keeping the
old table and code that runs on every boot.

## Considered Options

| Option | Why not |
|---|---|
| Drop `oidc_settings` and the boot move; an instance from before 1.6.0 starts 1.6.0 once first, or pairs again | Chosen |
| Keep the boot move | Dead code on every boot, for an upgrade path that one start of 1.6.0 covers |

## Decision Outcome

Chosen option: "Drop the table and the move", because every instance that ran 1.6.0 has
already moved, and the rest can pair again. It shipped as a breaking change.

### Consequences

* Good, because boot no longer carries a migration step in code.
* Bad, because skipping from before 1.6.0 straight to a later release loses the pairing.
* Revisit never: bringing the move back would need the dropped table back too.
