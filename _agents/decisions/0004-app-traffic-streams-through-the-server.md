---
status: accepted
date: 2026-11-19
decision-makers: the owner
---

# The app's own uploads and downloads stream through the server

## Context and Problem Statement

Engrafo's browser uploads straight to the bucket by a presigned URL, which needs CORS set
on every bucket. Here one instance mixes providers (AWS S3, MinIO, RustFS, Backblaze B2),
and their CORS support and configuration differ.

## Considered Options

| Option | Why not |
|---|---|
| Stream through the server: `PUT` and `GET /api/documents/:id/content` | Chosen |
| Presigned browser uploads and downloads, as Engrafo | Every bucket would need CORS, and every provider configures it differently |

## Decision Outcome

Chosen option: "Stream through the server", because no bucket needs CORS and every
backend behaves the same. The server counts and hashes the bytes as they pass, so it
knows a document is whole before calling it ready.

### Consequences

* Good, because adding a bucket needs no setting at the provider.
* Bad, because the server carries all of the app's traffic.
* Bad, because the content routes are on the app's own origin, so they must stay safe as
  such (`nosniff`, `Content-Security-Policy: sandbox`, no CORS).
* Revisit if the server's bandwidth becomes the limit.
