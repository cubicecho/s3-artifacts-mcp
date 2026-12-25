# Domain model

What s3-artifacts-mcp is made of: its concepts, who may change them, and what always
holds. This file lives at `_agents/domain-model.md` and describes the code **as it is on
this branch**. Use these terms, and only these, in code, tests, docs and reviews.

Code is named as a path from the repo root or as `path::Symbol`, never by a bare name, so
tools can follow each reference to the code.

## Purpose

A self-hosted store an agent uploads artifacts to over MCP and gets share links back
from. Goals, users and non-goals are in [vision.md](vision.md); where the code is, in
[map.md](map.md).

## Flow

```mermaid
flowchart LR
  owner[Owner] -->|adds and tests| bucket[Bucket]
  owner -->|mints| key[API key]
  key -->|reaches| endpoint[MCP endpoint of a bucket]
  endpoint -->|upload_document / create_upload| document[Document]
  owner -->|upload or scan| document
  document -->|tagged with| tag[Tag]
  document -->|createShareLink| link[Share link]
  link -->|opened from the bucket| recipient[Recipient]
  document -->|served at /a/:id| page[Artifact page]
  page -->|opened from this server| reader[Reader]
```

- **An agent hands over a file:** an API key reaches one bucket's MCP endpoint, an upload
  makes a document there, and the same call makes its share link, whose URL the agent
  gives its user.
- **The owner manages:** buckets, documents (upload, scan, rename, move, re-key, delete),
  tags, share links, API keys and app settings, all through the app.
- **A recipient opens a share link** straight from the bucket. Nothing in this system is
  in the path.
- **A reader opens an artifact page** at `/a/:id`. The server streams the document from its
  bucket, for as long as the document exists.

Dependencies point from the specific to the general: a share link knows its document, a
document its bucket, and every row its owner. A bucket knows nothing of MCP keys; a key's
bucket limit names buckets.

## Actors

Who can change things, and through what.

| Actor | Is | Reaches the system through | May change |
|---|---|---|---|
| Owner | The one person who set the instance up | A session: `/graphql` and the content routes under `/api` | Everything they own: buckets, documents, tags, share links, API keys, app settings, OIDC providers |
| Agent | An MCP client holding an `s3a_` API key | `/mcp/b/:slug` only, for buckets with MCP on and inside the key's bucket limit | In a writable bucket: documents it uploads, new versions of any text document there, tags, and share links. In a read-only one: nothing |
| Recipient | Anyone holding a share link | The bucket's public endpoint, never this server | Nothing |
| Reader | Anyone who has a ready document's id, with no session, key or token | `/a/:id` on this server, on the content host when there is one | Nothing |
| Setup visitor | Whoever reaches an instance with no owner | The setup page, with the setup code (or within the open setup window) | Makes the owner, and may pair an OIDC provider |
| Background work | The sweeper and the document mover, in the server process | Direct database and storage access | Only pending documents and versions past the owner's limit (sweeper), and documents with a move under way (mover) |

## Lifecycles

### Instance

```mermaid
stateDiagram-v2
  [*] --> NoOwner
  NoOwner --> Owned: setUp with the setup code, or a first OIDC sign-in, by the setup visitor
  Owned --> Owned: every other sign-up refused
```

Whether there is an owner is `server/src/auth/owner.ts::hasOwner`.

### Document

```mermaid
stateDiagram-v2
  [*] --> pending_upload: createDocumentUpload, upload_document or create_upload
  [*] --> ready: scanBucket finds an object no document has a version at
  pending_upload --> ready: the bytes arrive, exactly the declared size
  pending_upload --> [*]: short, long or failed body, or swept when idle too long
  ready --> ready: rename, re-key, move, tag, update_document
  ready --> [*]: deleteDocument (row and every version's object), or the bucket's documents forgotten
```

Only `ready` documents are listed, shared or moved. A document is made with its version 1,
which goes live as it becomes ready. Becoming ready is
`server/src/documents/versions.ts::markReady`, guarded on `pending_upload`. A later version
comes from `server/src/mcp/updates.ts::updateText`: its row is added before its bytes and
removed again when it doesn't go live. Restarting the
sweep clock is `server/src/documents/rows.ts::claimPending`; the sweep is
`server/src/documents/sweep.ts::sweepPendingUploads`.

### Version

```mermaid
stateDiagram-v2
  [*] --> kept: made with its document, or by update_document
  kept --> live: its bytes are stored
  live --> kept: another version goes live
  kept --> pruned: past the owner's limit and over an hour old, by the sweeper
  kept --> [*]: its update failed
  pruned --> [*]: object deleted, then the row
```

Live is `documents.live_version_id`, and pruned is `document_versions.pruned_at`. A pruned
version is hidden from the API and can't go live, but its row stays, and still names its
key, until the bucket has deleted the object. Both steps are
`server/src/documents/prune.ts::pruneVersions`.

### Document move

```mermaid
stateDiagram-v2
  [*] --> copying: moveDocument, by the owner
  copying --> deleting: copy checked, document switched to the new object
  copying --> cleaning: copy failed, or the document changed meanwhile
  deleting --> [*]: old object deleted
  deleting --> cleaning: old bucket refused the delete, document switched back
  cleaning --> failed: copy deleted
  failed --> copying: moveDocument again
  failed --> [*]: dismissDocumentMove
```

Every transition is an update guarded on the move's current state: `advance` in
`server/src/documents/mover.ts::createDocumentMover`, or, where the document switches
object, `switchOver` and `switchBack` in the same file, which change the move and the
document in one transaction. A finished move has no row.
`server/src/documents/mover.ts::startMoveRecovery` finishes or undoes unowned moves at boot
and on a timer.

### Share link

```mermaid
stateDiagram-v2
  [*] --> active: createShareLink or an MCP share
  active --> expired: past expires_at
  active --> revoked: no version is at the key the link was signed for any more (re-key, move or prune)
  expired --> revoked: no version is at the key any more
  active --> [*]: deleteShareLink (row only; the URL still works)
```

The state is worked out, never stored: `server/src/share-links/state.ts::shareLinkState`.
Revoked wins over expired. Another version going live revokes nothing.

### API key

Minted by the owner's session (`createApiKey`), optionally limited to buckets and given an
expiry; used by agents until it expires or is revoked (`revokeApiKey`), both in
`server/src/api-keys/resolvers.ts`.

## Invariants

| Invariant | Enforced by |
|---|---|
| While the instance has an owner, the system shall refuse to create any other user. | `server/src/auth/owner.ts::refuseSecondUser`, from `databaseHooks.user.create.before` in `server/src/auth/better-auth.ts::createAuth` |
| The system shall scope every generated read to the caller's own rows. | `server/src/graphql/tenancy.ts::scope`, held to every table by `server/src/__tests__/graphql/tenancy.test.ts` |
| A document shall become `ready` only when its stored bytes are exactly its declared size. | `server/src/documents/upload.ts::createUploadHandler`, `server/src/mcp/uploads.ts::completeUpload`, then `server/src/documents/versions.ts::markReady` |
| No two documents shall name the same object in one bucket. | `uq_documents_bucket_object_key` in `db/src/models/documents.ts` |
| The system shall refuse to delete a live version by itself. | The `live_version_id` foreign key in `db/src/models/documents.ts` |
| A ready document's key, size, type and hash shall be its live version's. | `server/src/documents/versions.ts`, and `switchOver` and `switchBack` in `server/src/documents/mover.ts::createDocumentMover` |
| A document with more than one version shall not be moved to another bucket. | `server/src/documents/move.ts::moveDocument`, and `switchOver` in `server/src/documents/mover.ts::createDocumentMover` |
| A document's row shall be deleted only once the object of every version it has is deleted. | `server/src/documents/versions.ts::deleteEmptiedDocument`, from `server/src/documents/delete.ts::deleteDocument` |
| An update shall go live only while the version it was made from is still live. | `server/src/documents/versions.ts::claimVersion`, `server/src/documents/versions.ts::makeVersionLive` |
| The system shall prune a version only while it is not live, is past its owner's limit and is over an hour old. | `server/src/documents/prune.ts::pruneVersions` |
| A pruned version's row shall be deleted only once its object is. | `server/src/documents/prune.ts::pruneVersions` |
| A version being pruned shall not go live or be listed. | `server/src/documents/versions.ts::makeVersionLive`, `server/src/graphql/tenancy.ts::scope` |
| No document shall have two versions with the same number. | `uq_document_versions_document_id_number` in `db/src/models/document-versions.ts` |
| No two buckets on the instance shall share a slug. | `uq_buckets_slug` in `db/src/models/buckets.ts` |
| No owner shall have two tags whose names differ only in case. | `uq_tags_user_name` in `db/src/models/tags.ts`, checked first by `server/src/tags/names.ts::createTagRow` |
| When no version of a document is at the key a share link was signed for, the system shall report that link revoked, whatever its expiry. | `server/src/share-links/state.ts::shareLinkState` |
| When a re-key or move cannot delete the old object, the system shall put the version back on it, so no link reported revoked still opens. | `server/src/documents/rekey.ts::rekeyDocument`, `server/src/documents/mover.ts::createDocumentMover` |
| An MCP tool shall read only documents in its endpoint's bucket. | `inBucket` in `server/src/mcp/access.ts` |
| An API key shall reach no bucket outside its limit, and an unreadable limit shall reach none. | `server/src/api-keys/bucket-limit.ts::parseBucketLimit`, `server/src/api-keys/bucket-limit.ts::reachesBucket` |
| The system shall never store or return a bucket secret or share URL in the clear. | `server/src/core/secrets.ts::createSecretBox`, and the columns excluded in `server/src/graphql/build-schema.ts` |

## Glossary

### The instance

#### Instance

One running copy of s3-artifacts-mcp with its database: one owner, their buckets and
everything in them. Owner: `server/src/index.ts`.

#### Owner

The one person who set the instance up. Only they can sign in; every other address is
refused. Owner: `server/src/auth/owner.ts::ownerId`; the `users` row.

#### Setup code

The code that lets someone set up an instance with no owner yet, either the one in
`SETUP_CODE` or one the server makes up and writes to its log. `OPEN_SETUP` lets anyone
in for 15 minutes instead. Owner: server-kit's `createSetupGate`, built in
`server/src/index.ts` and kept on the instance as `auth.setupGate`.

#### Sign-in link

A one-time link that signs the owner in: emailed, made from a signed-in device, or printed
by the recovery command. Owner: `server/src/auth/recovery.ts::recoveryLink`; server-kit's
sign-in links.

#### OIDC provider (pairing, setup URL)

An identity provider the owner signs in with, added by pasting its setup URL. Up to five.
Owner: `db/src/models/sso-providers.ts::ssoProviders`, `server/src/sso/resolvers.ts`;
the plugin `@cubicecho/better-auth-oidc-pairing`.

#### App settings

The owner's own limits and defaults: the largest upload, a new share link's expiry and
permission, the CDNs an artifact page may load scripts and styles from, and how many versions
of a document are kept. Owner:
`db/src/models/app-settings.ts::appSettings`,
`server/src/app-settings/app-settings.ts::readAppSettings`; GraphQL type `AppSettings`.

### Buckets

#### Bucket

A place files are kept, on any S3-compatible provider, with its own address and keys.
The owner adds as many as they like. Owner: `db/src/models/buckets.ts::buckets`,
`server/src/buckets/resolvers.ts`.

#### Slug

A bucket's short name, unique on the instance, which names its MCP endpoint. Owner:
`server/src/buckets/input.ts`.

#### Preset (provider)

A starting point for the bucket form (AWS S3, MinIO, RustFS, Backblaze B2). It only fills
fields. Owner: `server/src/buckets/presets.ts::BUCKET_PRESETS`; the `provider` column.

#### Endpoint and public endpoint

The address the server reaches a bucket at, and the address share links and upload URLs
are signed for, which recipients and agents must be able to reach. Owner: the `endpoint`
and `public_endpoint` columns of `db/src/models/buckets.ts::buckets`.

#### Bucket test

The check run before a bucket's connection is saved: reach the bucket, write, read and
delete a probe file, and try a share link. Owner: `server/src/buckets/test.ts`.

#### Scan

Turning the files already in a bucket into documents, where they are. Nothing is moved or
renamed. Owner: `server/src/documents/scan.ts::scanBucket`.

### Documents

#### Document

A file in one of the owner's buckets, with its title, filename, type, size and tags.
Owner: `db/src/models/documents.ts::documents`.

#### Version (number)

One set of bytes a document has had, numbered from 1 within the document. Every document
has a version 1. Owner: `db/src/models/document-versions.ts::documentVersions`.

#### Live version

The version a document serves: what the app shows, a new share link opens and an agent
reads. A pending document has none yet. Owner: `documents.live_version_id`; the
document's own key, size, type and hash are a copy of its live version's
(`server/src/documents/versions.ts`).

#### Version limit (keep every version, keep the last N)

How many of each document's newest versions are kept. Every one is, until the owner sets a
number; the live version always stays, on top of that number when it is older than those.
Owner: `app_settings.keep_versions`, where 0 keeps every version (`db/src/models/app-settings.ts::KEEP_EVERY_VERSION`).

#### Prune

Deleting a version past the version limit, file and all, within minutes of its being an hour
old. It can't be undone, and a share link to it stops working. Owner:
`server/src/documents/prune.ts::pruneVersions`; the `pruned_at` column.

#### Pending and ready

A pending document is one whose bytes have not all arrived; it is not listed and is
cleaned up if they never do. A ready one is in its bucket and usable. Owner:
`db/src/models/documents.ts::DocumentStatus`.

#### Object key

Where a version's bytes sit in its document's bucket. An uploaded file gets a fresh id, its
version's number and its filename; a scanned one keeps the key it was found at. Owner:
`server/src/documents/keys.ts`.

#### Re-key (revoke all links)

Moving the bytes of every version of a document to new keys in the same bucket, which kills every share link
made for it. A version whose bytes never arrived has no links and stays where it is. Owner: `server/src/documents/rekey.ts::rekeyDocument`.

#### Move

Sending a document, which must have only one version, to another bucket. It runs in the background, and like a re-key it
kills the document's links. Owner: `server/src/documents/move.ts::moveDocument`,
`db/src/models/document-moves.ts::documentMoves`.

#### Tag

The owner's label for documents, with a colour, unique by name ignoring case, and usable
across every bucket. Owner: `db/src/models/tags.ts::tags`,
`db/src/models/document-tags.ts::documentTags`, `server/src/tags/names.ts`.

### Sharing

#### Share link

A link anyone can open, until it expires, to view or download one document, in the version
that was live when the link was made, served
straight from its bucket. Owner: `db/src/models/share-links.ts::shareLinks`,
`server/src/share-links/create.ts::createShareLink`.

#### Permission (view, download)

Whether a share link asks the browser to show the file or save it. It is not copy
protection. Owner: `db/src/models/share-links.ts::ShareLinkPermission`.

#### Expiry

When a share link stops working: a whole number of hours from 1 to 168 (7 days, the most
S3 allows). Owner: `server/src/share-links/expiry.ts`.

#### Link state (active, expired, revoked)

Whether a share link still opens. Revoked means no version of its document is at the key it
was made for. Owner: `server/src/share-links/state.ts::ShareLinkState`.

#### Artifact page

A document's permanent address, `/a/` and its id, which opens for anyone who has it and
never expires. The server streams the file from its bucket. A page runs its scripts walled
off from the app and from other pages, with no cookies or storage. Owner:
`server/src/documents/artifact.ts::createArtifactRouter`,
`server/src/http/artifact-policy.ts::artifactPolicy`.

### Agents

#### API key (bucket limit)

A secret an agent uses to reach the MCP endpoints, starting `s3a_`, made by the owner and
optionally limited to some buckets. Owner: `db/src/models/auth.ts::apikeys`,
`server/src/api-keys/bucket-limit.ts::BucketLimit`.

#### MCP endpoint (enabled, writable)

The address an agent connects to for one bucket. The owner turns it on per bucket, and
makes it writable to let the agent upload, update text documents, tag and share. Owner:
`server/src/mcp/endpoint.ts`; the `mcp_enabled` and `mcp_writable` columns.

#### Tool

One thing an agent can ask the endpoint to do: list, read, upload, complete an upload,
update, share or tag. Owner: `server/src/mcp/tools.ts::READ_TOOLS`,
`server/src/mcp/tools.ts::WRITE_TOOLS`.

#### Upload URL

A short-lived address an agent's shell sends a file to directly, for files too large or
binary to pass inline. Owner: `server/src/mcp/uploads.ts::startUpload`.

### Internals

#### Storage

One bucket's operations (head, stream, upload, copy, delete, presign) behind one
interface, with an in-memory version for tests. Owner:
`server/src/storage/storage.ts::Storage`, `server/src/storage/s3.ts`,
`server/src/__tests__/memory-storage.ts`.

#### Storage registry

The cache of one `Storage` per bucket id, cleared on every bucket write. Owner:
`server/src/storage/registry.ts::createStorageRegistry`.

#### Secret box

Seals bucket secrets and share URLs with a key derived from `BETTER_AUTH_SECRET`, one
purpose per kind. Owner: `server/src/core/secrets.ts::createSecretBox`.

#### Content URL

A 15-minute signed address of a document's bytes on the app's own origin, for `<img>`
and `<iframe>`, which cannot send a header. Owner:
`server/src/documents/content-url.ts::signedContentUrl`.

#### Row scope

The condition ANDed into every generated read so a caller sees only their own rows.
Owner: `server/src/graphql/tenancy.ts::scope`.

#### Sweeper

Drops pending documents left idle too long, and prunes old versions, every few minutes. Owner:
`server/src/documents/sweep.ts::startSweeper`.

#### Document mover

Runs moves in the background and recovers them after a restart. Owner:
`server/src/documents/mover.ts::createDocumentMover`.

## Explain test

The owner sets up the instance with the setup code and adds buckets, each tested before
it is saved and each with a slug. They mint an API key, perhaps limited to some buckets,
and turn on a bucket's MCP endpoint, writable if the agent may upload and update. The agent calls a
tool: it uploads text inline, or asks for an upload URL and sends a file there. The
document is pending until its bytes arrive whole, then ready, tagged by name, and given a
share link with a permission and an expiry, signed for the bucket's public endpoint. The
agent hands the link to its user, a recipient, who opens it straight from the bucket. The
link is active until it expires, or revoked once the owner re-keys or moves the document, or its
version is pruned. The owner may keep only the last few versions of each document; the sweeper
prunes the rest.
Every ready document also has an artifact page, which never expires and which any reader
who has its id opens through the server. The owner can also scan a bucket to make
documents of the files already in it.
