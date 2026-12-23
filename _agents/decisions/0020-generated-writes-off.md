---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# Every generated GraphQL write is off

## Context and Problem Statement

drizzle-graphql generates insert, update and delete mutations for every table. Here every
write is a step in a lifecycle: a document without its object is not a document, and a
bucket without a passing test is not saved.

## Considered Options

| Option | Why not |
|---|---|
| Turn every generated write off; hand-write each mutation | Chosen |
| Keep the generated writes, as for a plain CRUD schema | They would bypass every lifecycle and check |

## Decision Outcome

Chosen option: "Every generated write off", because no write here is a plain row change.
`features` in `server/src/graphql/tenancy.ts` disables them, and
`server/src/graphql/build-schema.ts` adds the empty `Mutation` type the hand-written SDL
extends.

### Consequences

* Good, because a write cannot skip its lifecycle.
* Bad, because every write is hand-written, with its own SDL and tests.
* Revisit if a table appears whose rows really are plain data.
