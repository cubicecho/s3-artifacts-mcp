---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# Tags live in Postgres, and buckets have no folders

## Context and Problem Statement

Documents need organising. Engrafo uses folders. S3 has keys with `/` in them and object
tags, which some providers support poorly.

## Considered Options

| Option | Why not |
|---|---|
| Tags in Postgres, owned by the owner and unique by name ignoring case; objects flat at each bucket's top level | Chosen |
| Folders, as Engrafo | Moves and renames would mean copying objects; tags do the same job |
| S3 object tags | Live per object and per provider, cannot span buckets, and are not queryable |

## Decision Outcome

Chosen option: "Tags in Postgres, no folders", because tags can span buckets, are queried
with the rest of the data, and never touch an object. The tree is buckets with their
documents flat beneath, every bucket collapsed until opened. A dropped folder uploads
flat, and a scanned key with `/` in it is shown flat.

### Consequences

* Good, because organising never moves bytes.
* Bad, because a bucket's own folder structure is not shown as folders.
* Revisit if owners need nested structure that tags cannot give.
