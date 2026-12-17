---
status: accepted
date: 2026-11-27
decision-makers: the owner
---

# An OIDC sign-in does not require an id token

## Context and Problem Statement

`main` once set genericOAuth's `requireIdTokenVerification: true`. Sign-in moved to
`@better-auth/sso`, which verifies an id token whenever the provider sends one, but has
no option to refuse a token response without one: it reads userinfo instead, over the
back channel.

## Considered Options

| Option | Why not |
|---|---|
| Accept what `@better-auth/sso` does, and fix it there if needed | Chosen |
| A workaround in this repo that refuses a response without an id token | Logic that belongs in the plugin or upstream, duplicated here |

## Decision Outcome

Chosen option: "Accept the plugin's behaviour", because userinfo over the back channel is
still a verified answer from the provider, and a fix belongs in
`@cubicecho/better-auth-oidc-pairing` or `@better-auth/sso`, not here.

### Consequences

* Good, because sign-in stays the plugin's work.
* Bad, because a provider that sends no id token is accepted.
* Revisit if the plugin or `@better-auth/sso` gains an option to require one.
