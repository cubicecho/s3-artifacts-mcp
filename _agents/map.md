# Map

Where things are in s3-artifacts-mcp. This file lives at `_agents/map.md` and describes
the code as it is on this branch. What the concepts are is in
[domain-model.md](domain-model.md); why it is shaped this way, in
[decisions/](decisions/). Every path in it is written from the repo root, folders with a
trailing slash, so tools can follow it to the code.

## Running pieces

One container serves the app, the API, the content routes, the artifact pages and the MCP
endpoints. Share links and MCP upload URLs go straight to the bucket's public endpoint,
past the server.

```mermaid
flowchart LR
  browser[Owner's browser] -->|/graphql, /api| server[Server :3005]
  agent[Agent] -->|/mcp/b/:slug| server
  server -->|SQL| db[(Postgres 18)]
  server -->|S3 API on endpoint| bucket[(Buckets)]
  agent -->|presigned PUT on public endpoint| bucket
  recipient[Link recipient] -->|presigned GET on public endpoint| bucket
  reader[Artifact page reader] -->|/a/:id| server
  server -->|SMTP, optional| mail[Mail server]
  server <-->|registration, sign-in| oidc[OIDC providers]
```

## Packages

npm workspaces, one per folder.

| Package | Is | Depends on |
|---|---|---|
| `app/` (`@cubicecho/s3-artifacts-mcp-app`) | The browser app: a Vite SPA built to `app/dist/` and served by the server | No workspace; it reads the server's printed SDL for its types |
| `server/` (`@cubicecho/s3-artifacts-mcp-server`) | The GraphQL API, the content routes, the OIDC routes and the MCP endpoints, run by Node 26 with no build step | `db/` |
| `db/` (`@cubicecho/s3-artifacts-mcp-db`) | The Drizzle models, relations, migrations and the connection | No workspace |

## Folders

One phrase per folder: the concept it holds.

| Folder | Holds |
|---|---|
| `app/.storybook/` | Storybook's setup, and the Apollo mocking the stories run on (`app/.storybook/graphql.tsx`) |
| `app/public/` | Static files copied as they are (the favicon) |
| `app/src/` | `app/src/main.tsx` (providers and the router), `app/src/consts.ts` and `app/src/defaults.ts` (the app's numbers) |
| `app/src/components/` | cubeui shells (page, card and sidebar layouts, `LoadState`, form fields): vendored, lint off |
| `app/src/components/ui/` | cubeui primitives from the registry: vendored, lint off |
| `app/src/components/layouts/` | The signed-in shell around every page (`app-layout`) and the auth guard (`require-auth`) |
| `app/src/components/domain/` | This app's components (bucket tree, upload panel, document cards, share links, tags, settings sections, setup) and the stories' mock servers (`*-fixtures.ts`) |
| `app/src/routes/` | One page per route: login, verify, sso, link, documents, document, tags, settings |
| `app/src/lib/` | Hooks and helpers that are not components: Apollo, auth, the `Library` query, filters, uploads, share links, tags, settings tabs, ids |
| `server/src/` | `server/src/index.ts` (boot) and `server/src/recover.ts` (the recovery command) |
| `server/src/core/` | What belongs to no one concept: config, preflight, defaults, errors, validation, context, secrets, the limiter |
| `server/src/http/` | The Express app (`createApp`), health, shutdown, the content and OIDC routes, the artifact pages and their own host, forwarded headers |
| `server/src/graphql/` | Building the schema from Drizzle: tenancy (scopes), naming, the handler, the SDL printer |
| `server/src/auth/` | better-auth, the owner gate, sign-in throttle, email, recovery, the auth resolvers |
| `server/src/sso/` | The GraphQL for pairing OIDC providers |
| `server/src/api-keys/` | Minting and revoking API keys, and their bucket limit |
| `server/src/buckets/` | Bucket input, presets, the connection test, the bucket resolvers |
| `server/src/storage/` | The `Storage` interface, its S3 implementation, and the per-bucket registry |
| `server/src/documents/` | The document lifecycle: create, versions, upload and download streams, scan, re-key, move and mover, sweep, content URLs, and the artifact page (`server/src/documents/artifact.ts`) |
| `server/src/share-links/` | Signing share links, their expiry and their worked-out state |
| `server/src/tags/` | Tag name rules (shared with MCP), tagging, the tag resolvers |
| `server/src/app-settings/` | The owner's settings row: read, bounds, update |
| `server/src/mcp/` | The per-bucket MCP endpoint, its bucket scope (`access`), tools and uploads |
| `server/src/__tests__/` | Server tests, in the same folders as `server/src/`; `helpers.ts` and the in-memory storage at its root |
| `db/src/` | The connection (`db/src/index.ts`), `db/src/schema.ts`, `db/src/relations.ts` (drives the GraphQL schema), `db/src/migrate.ts`, `db/src/defaults.ts` |
| `db/src/models/` | One file per table group: auth, users, sso-providers, buckets, documents, document-versions, document-moves, share-links, app-settings, tags, document-tags |
| `db/src/__tests__/` | Tests of the db package itself |
| `db/drizzle/` | The migrations, one folder each |
| `.github/workflows/` | `ci.yml` (check, postgres, integration, boot) and `release.yml` (semantic-release, GHCR) |
| `_agents/` | These notes |

Root files worth knowing: `Dockerfile`, `docker-compose.dev.yml` (Postgres and RustFS for
development), `docker-compose.yml` (the stack, built from this checkout),
`docker-compose.quickstart.yml` (the stack, pulled from GHCR: what self-hosters paste),
`vitest.config.ts` (the node, dom and storybook projects), `biome.json` (lint and format,
and the vendored files it leaves alone).

## Architecture invariants

| Invariant | Enforced by |
|---|---|
| The `db` package shall depend on no other workspace. | `db/package.json` (its dependencies) |
| The `app` package shall depend on no other workspace; it shall know the server only by the SDL in `server/__generated__/`. | `app/package.json`, `app/codegen.ts` |
| Every model shall keep the shared schema conventions. | `server/src/__tests__/db/schema-conventions.test.ts` |
| The Postgres version shall be the same in the compose files, CI and PGlite. | `server/src/__tests__/db/postgres-version.test.ts` |
| Every `*.integration.test.ts` file shall run against a real bucket in CI, with nothing skipped. | The "No integration test was skipped" step in `.github/workflows/ci.yml` |

## Entry points

| Entry | Starts or exposes |
|---|---|
| `server/src/index.ts` | The server: preflight, wait for Postgres, migrate, `createApp`, listen, stop on a signal. The only file that opens a port |
| `server/src/recover.ts` | `npm run recover`: prints a sign-in link for the owner |
| `app/src/main.tsx` | The browser app |
| `/graphql` | Every read and write the app makes (session) |
| `/api/documents/:id/content` | A document's bytes: `PUT` streams in, `GET` streams out (`server/src/http/content.ts`) |
| `/a/:id` | A published document's artifact page, with no sign-in (`server/src/documents/artifact.ts`, mounted by `server/src/http/artifacts.ts`) |
| `/api/auth/...` | The two legs of an OIDC sign-in (`server/src/http/sso.ts`) |
| `/mcp/b/:slug` | One bucket's MCP endpoint (`server/src/mcp/endpoint.ts`) |
| `/healthz` | `{ ok, version }`, 503 while Postgres is unreachable (`server/src/http/app.ts`, `server/src/http/health.ts`) |

## Outside systems

| System | Direction | Through |
|---|---|---|
| PostgreSQL 18 | Read and write | `db/src/index.ts` |
| S3-compatible buckets (AWS S3, MinIO, RustFS, Backblaze B2) | Read and write, on `endpoint`; presigned on `public_endpoint` | `server/src/storage/s3.ts` |
| SMTP server (optional) | Out: sign-in links | `server/src/auth/email.ts` |
| OIDC providers | Both: client registration and sign-in | `@cubicecho/better-auth-oidc-pairing`, `server/src/http/sso.ts` |

## Generated and vendored

Not edited by hand.

| Path | Made by | In git |
|---|---|---|
| `server/__generated__/` | `npm run codegen` | No |
| `app/src/__generated__/` | `npm run codegen` | No |
| `db/drizzle/` | `npm run db:generate`, after a change to `db/src/models/` | Yes: migrations ship, and a shipped one is never edited |
| `app/src/components/ui/`, the cubeui shells in `app/src/components/`, cubeui's helpers in `app/src/lib/` (`utils.ts`, `tree.ts`, `format.ts`, `color.ts` and the rest) and `app/cubeui-*.css` | `npx shadcn add` from the cubeui registry | Yes, kept as published; lint and format off in `biome.json`, whose `overrides` list is the exact set |
| `app/dist/` | `npm run build` | No |
| `app/storybook-static/` | `npm run build-storybook` | No |

## Deployment

| Environment | Runs on | Released by |
|---|---|---|
| Self-hosted instances | `ghcr.io/cubicecho/s3-artifacts-mcp` (one image, `node:26-slim`), beside Postgres, from `docker-compose.quickstart.yml` | semantic-release on `main` (`.github/workflows/release.yml`) |
| Development | `npm run dev` against `docker-compose.dev.yml` | Nothing |

| What | Port |
|---|---|
| Server (API, and the app in production) | 3005 |
| Vite dev server | 3001 |
| Dev Postgres | 5437 |
| Dev RustFS API / console | 9010 / 9011 |

The ports differ from Engrafo's (3004, 3000, 5436, 9000/9001) so both run on one machine.
Change one and change it everywhere it is written: `server/src/core/defaults.ts`
(`HTTP_DEFAULTS`), `app/vite.config.ts`, the compose files, `.env.example` and the
README.
