---
status: accepted
date: 2026-12-25
decision-makers: the owner
---

# Old versions are pruned to the owner's limit, in two steps

## Context and Problem Statement

Every update of a document adds a version and an object ([0025](0025-documents-have-versions.md)),
so a bucket grows for as long as agents work. The owner needs a limit. Deleting a version
touches a bucket and a database that share no transaction, while updates, re-keys and
deletes of the same document may be running.

## Considered Options

| Option | Why not |
|---|---|
| Stamp the version, delete its object, then its row | Chosen |
| Delete the object, then the row, with no stamp | Making an old version live in between would serve a file that is gone |
| Delete the row, then the object | A refused delete leaves an object nothing names |
| Hold the document's row lock while the bucket deletes | Updates wait for as long as the bucket takes |
| A lifecycle rule on the bucket | It can't tell which version is live, and not every provider has one |

## Decision Outcome

Chosen option: "Stamp the version, delete its object, then its row", because at every
point a failure leaves something the next sweep can finish
(`server/src/documents/prune.ts::pruneVersions`).

- **`app_settings.keep_versions` is a number, and 0 keeps every version.** It is the default,
  so an upgrade deletes nothing. It isn't null, because `updateAppSettings` reads a null as
  "unchanged".
- **The newest N are kept, and the live version is never pruned.** When it is older than
  those N, it is kept as well, so the document has N + 1.
- **A version under an hour old is neither pruned nor counted,** unless it is live. Its row
  comes before its bytes, so it may be an update that is still running or about to fail.
- **A pruned version's links read as revoked** once its row goes.

### Consequences

* Good, because a refused delete is retried until it works, and no object is orphaned.
* Good, because a document pruned to one version can be moved to another bucket again.
* Bad, because pruning can't be undone. The setting's description says so.
* Bad, because a version whose server was killed during the update has no object, and still
  counts once it is an hour old, so that document may keep one usable version fewer.
