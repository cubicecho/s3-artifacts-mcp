---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# OIDC providers come only from pairing in the UI

## Context and Problem Statement

Engrafo can configure an OIDC provider by `OIDC_*` variables or pair one from the UI. Two
sources for one setting means two paths to test, and an env provider that the UI cannot
change.

## Considered Options

| Option | Why not |
|---|---|
| Pairing from a setup URL in the UI only, by Dynamic Client Registration | Chosen |
| `OIDC_*` variables as well, as Engrafo | A second source of truth the owner cannot change from the app |

## Decision Outcome

Chosen option: "Pairing in the UI only", because a provider is a setting the owner
changes, not something needed before sign-in
([0012](0012-settings-in-the-ui-not-env.md)). A setup URL is pasted on the setup page with
the setup code, or in Settings → Auth by the owner. The work is
`@cubicecho/better-auth-oidc-pairing`'s; the plugin's `pinned` option is not passed.

### Consequences

* Good, because one path signs in with a provider, and the owner can unpair it.
* Bad, because a provider without Dynamic Client Registration cannot be used.
* Revisit if a provider the owner needs has no registration endpoint.
