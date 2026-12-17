---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# MCP is one endpoint per bucket, read-only unless the owner makes it writable

## Context and Problem Statement

An agent holding a key should reach only what the owner chose, and should not be able
to write unless asked. Engrafo has one `/mcp` that reads shared folders only.

## Considered Options

| Option | Why not |
|---|---|
| One endpoint per bucket (`/mcp/b/:slug`), off until enabled, read-only until `mcp_writable` | Chosen |
| One endpoint for every bucket, as Engrafo's single `/mcp` | An agent would learn about every bucket, and each tool would need a bucket argument |

## Decision Outcome

Chosen option: "One endpoint per bucket, read-only by default", because an endpoint is
then the agent's whole world: it never learns about another bucket, and writing is the
owner's choice per bucket. Write tools are registered only for a writable bucket, and
every tool re-reads the bucket row, so a switch holds from the next call.

### Consequences

* Good, because a client's reach is one setting the owner can see.
* Bad, because an agent that should write to two buckets needs two endpoints.
* Bad, because nothing over MCP can span buckets: there is no MCP tool to move a document.
* Revisit if agents need to work across buckets.
