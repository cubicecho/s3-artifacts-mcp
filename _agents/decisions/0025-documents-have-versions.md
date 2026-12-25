---
status: accepted
date: 2026-12-23
decision-makers: the owner
---

# Documents have versions, and the document's row copies the live one

## Context and Problem Statement

An artifact is a document that gets updated, so a document needs more than one set of
bytes and one of them to serve. The API, the list filters, the scan's unique index and
MCP all read a document's key, size, type and hash from its own row. Share links are
signed for a key, so versions also decide which links an update or a revoke touches.

## Considered Options

| Option | Why not |
|---|---|
| A `document_versions` row per version, with the live version's key, size, type and hash kept on the document as a copy | Chosen |
| Drop those columns from `documents` and join the live version everywhere | Breaks the API and every list query, for no change anyone sees |
| Reuse one key and overwrite the object | An update would change what an open link shows, and nothing could be restored |

## Decision Outcome

Chosen option: "A row per version, with a copy of the live one", because everything that
reads documents keeps working and serves the live version. Both sides change in one
transaction (`server/src/documents/versions.ts`).

- **Version 1 is made with the document,** before its bytes, so its key is claimed.
  `live_version_id` is null exactly while the document is pending.
- **Keys are `<objectId>-v<n>-<filename>`.** Version 1 of an upload uses the document's id;
  every other key uses a fresh uuid, so no key ever comes back. Keys made before versions,
  and scanned files' keys, stay as they are until a re-key or a move.
- **A raw link belongs to the version it was signed for.** It is revoked once no version of
  its document is at its key, so making another version live revokes nothing.
- **Going back moves only the live pointer** and the copy on the document's row. No version is
  added and no bytes are copied, so the owner can go forward again. A version whose file is
  not in the bucket can't be made live, and only the owner goes back: MCP has no tool for it.
- **"Revoke all links" re-keys every version,** one at a time, the live one first. When a
  later one fails, the error says some links were already revoked. A version that isn't live
  and has no object is passed over: only a live version is ever linked to.
- **Deleting a document deletes every version's object,** the live one last.
- **A document with more than one version cannot be moved** to another bucket: a move's row
  names one object.

### Consequences

* Good, because nothing that reads a document has to know about versions.
* Bad, because every write to a document's key, size, type or hash has to write its version
  too.
* Bad, because the migration is one-way: an older image run afterwards adds documents with
  no version.
* Bad, because a document an agent has updated over MCP can't be moved to another bucket.
  The owner kept the rule when `update_document` was added (2026-12-24); moving every
  version is work of its own.
