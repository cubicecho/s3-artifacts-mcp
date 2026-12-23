---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# There is no default bucket: every upload names its bucket

## Context and Problem Statement

The owner manages several buckets, and any of them can receive uploads. MCP is exposed
per bucket, so an agent's bucket is already its endpoint. The app's upload panel needs
some bucket to start from.

## Considered Options

| Option | Why not |
|---|---|
| No default; the app's upload panel preselects | Chosen |
| A default bucket in settings | A second way to say where a file goes, which MCP does not need and the app can do without |

## Decision Outcome

Chosen option: "No default; the app's upload panel preselects", because every upload
already has an obvious bucket: an agent's endpoint, or the one the owner picks. The panel
preselects the bucket open in the tree, else the only one, else the last used (kept in the
browser).

### Consequences

* Good, because no upload lands somewhere the owner did not choose.
* Bad, because the app asks for a bucket when nothing points at one.
* Revisit if uploads appear that come neither from an endpoint nor from the app.
