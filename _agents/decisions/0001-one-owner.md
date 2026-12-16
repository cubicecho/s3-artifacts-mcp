---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# An instance has one owner, and rows still carry theirs

## Context and Problem Statement

The store is for one person and the agents they run. Engrafo, which it was copied from,
has open registration. Letting anyone sign up would need sharing, roles and per-user
limits that v1 does not want, but closing the door for good would make a second account
a rewrite.

## Considered Options

| Option | Why not |
|---|---|
| One owner, refused at sign-up; every row keeps `user_id` and is scoped by it | Chosen |
| Open registration, as Engrafo | Sharing and roles nobody asked for |
| One owner with no `user_id` on rows | A second account would mean restructuring every table and query |

## Decision Outcome

Chosen option: "One owner, refused at sign-up; every row keeps `user_id`", because it
keeps v1 to one person while more accounts stay additive. The gate is better-auth's
`databaseHooks.user.create.before` (`server/src/auth/owner.ts::refuseSecondUser`), so it
holds for magic links and OIDC alike, and answers `FORBIDDEN` with "this instance already
has an owner".

### Consequences

* Good, because more accounts later need a `document_shares` table and a wider scope, not
  a new schema.
* Bad, because every query still carries the owner's scope, even with one owner. Never
  read "the" user, and never skip the scope because there is only one.
* Revisit if sharing documents with other accounts is wanted.
