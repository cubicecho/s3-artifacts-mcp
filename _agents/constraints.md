# Constraints

What every change to s3-artifacts-mcp must stay inside. This file lives at
`_agents/constraints.md`. Why the project exists is in [vision](vision.md); how its code
is written, in [conventions](conventions.md). Change a target only with the owner's
agreement. A target chosen among alternatives links its decision record instead of
repeating the reasoning.

## Fixed

Limits imposed from outside, which the project can't choose.

| Constraint | Imposed by | Checked by |
|---|---|---|
| PostgreSQL 18 or later | `uuidv7()`, which every id defaults to (`db/src/`, through the kit's `id()`) | The kit's `prepareDatabase` refuses an older server at boot. Tests: `server/src/__tests__/db/postgres-version.test.ts` (the compose files, CI and PGlite 0.5 agree) |
| Node 26 or later | The server and db have no build step: Node strips their types on load | `package.json` sets `engines`. CI runs `node-version: 26` in `.github/workflows/`. `Dockerfile` builds on `node:26-slim` |
| A presigned URL lasts at most 7 days | SigV4, so every share link | `server/src/core/defaults.ts::SHARE_LINK_DEFAULTS` (`maxExpiryHours`: 168). Tests: `server/src/__tests__/share-links/resolvers.test.ts`, `server/src/__tests__/app-settings/resolvers.test.ts` |
| One PUT carries at most 5 GiB | S3's PutObject, so an MCP `create_upload` | `server/src/core/defaults.ts::MCP_DEFAULTS` (`maxPresignedPutBytes`). Tests: `server/src/__tests__/mcp/endpoint.test.ts` |
| One CopyObject copies at most 5 GiB, so a larger re-key or move copies in parts | S3's CopyObject | `server/src/core/defaults.ts::COPY_DEFAULTS` (`maxSingleCopyBytes`). Tests: `server/src/__tests__/storage/s3.integration.test.ts` |
| An upload is at most 10,000 parts, so the upload limit stays at 50 GiB, under their 78 GiB | lib-storage's 10,000 parts of `UPLOAD_DEFAULTS.partSizeBytes` (8 MiB, about 78 GiB) | `server/src/core/defaults.ts::UPLOAD_DEFAULTS` (`maxUploadBytes`). Tests: `server/src/__tests__/app-settings/resolvers.test.ts` (a limit past it is refused). Nothing checks that `maxUploadBytes` stays under 10,000 × `partSizeBytes` |
| Some providers refuse the SDK's default checksums | Backblaze B2, older MinIO | Checksums are sent only when required, and a single key is deleted with `DeleteObject`. Test: `server/src/__tests__/storage/checksums.test.ts` |

## Targets

Measurable qualities the project commits to.

| Quality | Target | Checked by | Why |
|---|---|---|---|
| Compatibility | MCP clients on the 2025-era protocol and on 2026-07-28 both work, on the same `/mcp/b/:slug` URL | The kit's `bothEras()` runs each test on both eras. Tests: `server/src/__tests__/mcp/endpoint.test.ts`, `server/src/__tests__/mcp/mcp.integration.test.ts` | Agents in use speak both eras |
