# Vision

What s3-artifacts-mcp is for. This file lives at `_agents/vision.md`. It is the owner's
statement of purpose: change a goal or a non-goal only with their agreement. What the
project is made of is in [domain-model.md](domain-model.md); where its code is, in
[map.md](map.md).

## Purpose

**An agent generates an artifact, uploads it over MCP to a bucket, creates a share link
and hands that link to its user.** s3-artifacts-mcp is the small, self-hosted store in
between: one person's instance, keeping the documents' metadata in Postgres and their
bytes in S3-compatible buckets the owner configures, with one MCP endpoint per bucket.
Every feature serves that sequence or the owner's management of what it produces.

## Who uses it

| Who | Uses it to |
|---|---|
| The owner (one person per instance) | Set up buckets, upload, preview, tag, move and delete documents, hand out share links, and choose which buckets an agent may reach and write to. |
| An agent (an MCP client holding an `s3a_` API key) | Store what it made in one bucket and get back a link for its user, in one call for text it wrote, or two calls and a `curl` for a file on its disk. |
| The recipient of a share link | Open or download a file straight from the bucket, with no account and no app in the way. |
| The self-hoster (often the owner) | Run it as one container beside Postgres, from the quickstart compose file, and upgrade by the README. |

## Goals

- **Two upload paths for agents.** Text the model wrote itself goes inline in one tool
  call (`upload_document`). A file on the agent's disk goes by a presigned PUT that the
  agent's shell sends (`create_upload`, `curl`, `complete_upload`), so the bytes never
  pass through the model as tokens.
- **The link comes back in the same call.** Either upload can make the share link
  (`share`), so the common case needs nothing more.
- **Several buckets, on several accounts and providers** (AWS S3, MinIO, RustFS,
  Backblaze B2) side by side, each added and tested in the UI.
- **The owner decides what an agent reaches**: MCP per bucket, read-only unless the owner
  makes it writable, and API keys that may be limited to chosen buckets.
- **Settings live in the UI.** The environment holds only what is needed before the owner
  can sign in, or what is about the network.
- **Share links open while the app is down**, because they are signed for the bucket
  itself.
- **Self-hosting stays one paste**: one image on GHCR and a quickstart compose file.

## Non-goals

What it deliberately does not do, and what does it instead.

Won't do:

- **Not a document-management system.** Engrafo's processing is left out on purpose: no
  OCR, no search or embeddings, no folders, no trash, no merge or title suggestions, no
  receipts or document dates, no vision model, no backup or export, no watched folder, no
  duplicate detection. Use Engrafo for those.
- **No folders inside a bucket.** Objects sit at the bucket's top level and tags are the
  only way to organise ([0008](decisions/0008-tags-in-postgres-and-no-folders.md)).
- **No S3 object tags.** Tags live in Postgres.
- **No default bucket.** Every upload names its bucket
  ([0003](decisions/0003-no-default-bucket.md)).
- **Never renders uploaded HTML in the app.** It is only downloaded.
- **No bucket CORS.** The app's traffic streams through the server
  ([0004](decisions/0004-app-traffic-streams-through-the-server.md)).
- **No env var for a setting**, and no in-memory session store.
- **No Docker Hub.** The image is on GHCR only
  ([0015](decisions/0015-images-on-ghcr-only.md)).

Not now (may come later, each additive to the current model):

- **More than one account**, and sharing documents between accounts. Rows already carry
  `user_id`, so a `document_shares` table and a wider `documents` scope would be enough
  ([0001](decisions/0001-one-owner.md)).
- **Share links that go through the app**, for instant revocation, no 7-day cap and
  download counts ([0005](decisions/0005-share-links-are-presigned-on-the-bucket.md)).
- **Passwords on share links** ([0009](decisions/0009-no-share-link-passwords.md)).

## Stage

**In use and released.** v1 is finished; releases go to GHCR by semantic-release (5.0.0
at the time of writing), and self-hosters upgrade by the README. So:

- A change that breaks a self-hoster (an env var, the MCP tools' parameters, the API, the
  data volume) is a breaking change: a `!` commit and an upgrade note in the README.
- A shipped migration is never edited.
- Agents in the field learn the MCP tools from their descriptions, so renaming a tool or a
  parameter breaks them as surely as an API change.
- `npm run check && npm test` is the gate for every change, and CI's RustFS job proves the
  real bucket.
