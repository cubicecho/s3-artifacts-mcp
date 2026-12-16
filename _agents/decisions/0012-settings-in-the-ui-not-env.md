---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# Settings live in the UI; the environment holds only what is needed before sign-in

## Context and Problem Statement

Engrafo configures its bucket (`S3_*`), upload limit (`MAX_UPLOAD_BYTES`), OIDC (`OIDC_*`)
and session store (`SESSION_STORE`) in the environment. Here buckets are many and change
often, and a self-hoster should not edit a compose file and restart to change a limit.

## Considered Options

| Option | Why not |
|---|---|
| The environment holds only what is needed before the owner can sign in, or what is about the network; everything else is a setting in the UI | Chosen |
| Engrafo's environment variables | One bucket only, and a restart for every change |

## Decision Outcome

Chosen option: "Settings in the UI", because they change while the instance runs and the
owner is the one changing them. The environment keeps `DATABASE_URL`,
`BETTER_AUTH_SECRET`, `APP_URL`, `PORT`, `TRUST_PROXY`, `SETUP_CODE`, `OPEN_SETUP`,
`SMTP_URL`, `SMTP_FROM` and `DB_CONNECT_TIMEOUT_MS`. A value the owner may change is a
column of `app_settings`, checked against a bound in `server/src/core/defaults.ts`.

### Consequences

* Good, because nothing the owner tunes needs a restart.
* Bad, because a setting cannot be pinned by the deployment.
* Revisit if instances need to be configured without anyone signing in.
