---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# A scan makes existing objects documents where they are

## Context and Problem Statement

A bucket may already hold files put there by something else. The owner wants them listed
and shareable, but they are the owner's files, at keys the owner chose.

## Considered Options

| Option | Why not |
|---|---|
| A scan the owner starts, adding a `ready` row per object no document has, at its key | Chosen |
| Import by copying each object to an app-made key | Moves the owner's files, and costs a copy of every byte |
| Leave existing contents out (the first plan) | The owner could not share what is already there |

## Decision Outcome

Chosen option: "A scan the owner starts, at the object's own key", because it is cheap and
changes nothing in the bucket. Nothing is read, moved or renamed: no checksum, and the
type is guessed from the extension. The unique `(bucket_id, object_key)` index makes a
repeat or a racing scan add nothing twice.

### Consequences

* Good, because a scan is safe to repeat and never touches the owner's files.
* Bad, because a scanned document has no sha256, and re-keying it moves the owner's file
  to an app-made key (the confirm says so).
* Revisit if documents need checksums from the start.
