# AGENTS.md — s3-artifacts-mcp

## What this is

A small, self-hosted document store over S3-compatible buckets, so that an agent
can upload an artifact over MCP and hand its user a share link. One person owns an
instance, and one container serves it. It started as a copy of Engrafo
(`apps/engrafo`). v1 is finished and released; what it is for and what it won't
do are in the [vision](_agents/vision.md).

## Project notes

Read the ones that touch your change before starting it.

- [Vision](_agents/vision.md): what this is for, who uses it, and what it won't do.
- [Domain model](_agents/domain-model.md): concepts, actors, lifecycles, invariants,
  glossary.
- [Map](_agents/map.md): packages, folders, entry points, outside systems, generated
  paths, deployment and ports.
- [Constraints](_agents/constraints.md): limits and targets every change must keep.
- [Decisions](_agents/decisions/): why things are the way they are. Read the record
  before undoing one; a change of mind is a new record.
- [Conventions](_agents/conventions.md): where this project differs from the shared
  coding standards and the `cubicecho_*` skills, the library for each job, and house
  rules. These override them.
- [Traps](_agents/traps.md): read before changing the app's shell, pages or stories,
  the test setup, boot, storage clients, or GraphQL fields added to generated types.
- [Security](_agents/security.md): read before changing input handling, permissions or
  secrets.

## Skills to load

This file holds only what is true of this repo and easy to break. The generic
rules live in the skills (on the mcp_skills server). Load them, don't copy them
here.

| Working on | Load |
|---|---|
| Any TypeScript | `cubicecho_typescript`, then `coding-standards` with `references/preferences.md` |
| Server, schema, auth, SSO, errors, tests, Dockerfile, CI | `cubicecho_backend`, then the topic files it lists (`schema.md`, `auth.md`, `sso.md`, `errors-validation.md`, `testing.md`, `defaults.md`, `database.md`, `deploy.md`, `mcp.md`) |
| Components, pages, forms, stories | `cubicecho_frontend`, then `cubeui` before adding or updating a registry item |
| Commits, branches, releases | `cubicecho_typescript` → `git.md` |

Where this repo departs from them on purpose is in
[conventions](_agents/conventions.md#exceptions-to-the-shared-standards).

## Commands

```bash
npm run dev              # server (3005) + Vite dev server (3001, proxies /graphql, /api (the OIDC routes too) and /mcp)
npm run db:up            # Postgres on ${DEV_BIND:-127.0.0.1}:5437, RustFS on 9010 (console 9011), dev bucket `artifacts`
npm run db:down          # stop them
npm run db:generate      # new migration from a schema change
npm run db:migrate       # apply migrations
npm run codegen          # GraphQL types for both server and app
npm run check            # codegen + biome + tsc --noEmit, all three workspaces
npm test                 # Vitest: node, dom and storybook projects
npm run test:integration # the *.integration.test.ts files, against the bucket S3AM_IT_* names
npm run storybook        # Storybook on 6006
npm run build-storybook  # Static Storybook to app/storybook-static
```

`npm run check && npm test` is the gate. Run it before saying a change is done.

## Environment

**The environment holds only what is needed before the owner can sign in, or
what is about the network.** Everything else is a setting in the UI.

| Var | Why it is in env |
|---|---|
| `DATABASE_URL` | Settings live in the database. |
| `BETTER_AUTH_SECRET` | Signs sessions, and derives the keys that seal bucket secrets and share URLs ([security](_agents/security.md#secrets) says what rotating it breaks). |
| `APP_URL` (optional) | Magic-link and OIDC redirect URLs. |
| `ARTIFACT_ORIGIN` (optional) | Network fact: the content host, where artifact pages are served and the app is not. |
| `PORT` (optional) | Listening port. |
| `TRUST_PROXY` (optional) | The sign-in throttle needs it before anyone is signed in. |
| `SETUP_CODE`, `OPEN_SETUP` (optional) | Who may set up an instance that has no owner to ask. |
| `SMTP_URL`, `SMTP_FROM` (optional) | Emails the links people sign in with. |
| `DB_CONNECT_TIMEOUT_MS` (optional) | Boot, before the database answers. |

- **Don't add an env var for a setting.** A value the owner may change goes in
  the UI (a column of the `app_settings` row), checked against a limit in
  `core/defaults.ts` ([why](_agents/decisions/0012-settings-in-the-ui-not-env.md)). Engrafo's `S3_*`, `MAX_UPLOAD_BYTES`, `OIDC_*` and
  `SESSION_STORE` are gone on purpose. Don't bring them back.
- **Only `core/config.ts`, `core/preflight.ts` and the db package read
  `process.env`.** Everything else asks config.
- An env var appears in `core/config.ts`, `.env.example`, the README's table and
  the compose files. Changing one means changing all four.

## How the API is built

The rules are in `cubicecho_backend` → `schema.md`. What is particular here:

- **The schema is generated from `db/src/relations.ts`, not `schema.ts`.** A
  table with no entry there gets no relation fields.
- **Names come from `typeNames` (`graphql/naming.ts`)**: plural keys are
  singularized (`documents` → `Document`), except `appSettings`, which keeps
  its name (type `AppSettings`, read `appSettings`). Every `resolveSelection`
  passes `typeNameMapper: typeNames`, so a hand-written field answers in the
  generated type's shape.
- **Every generated write is off.** `features` in `graphql/tenancy.ts` disables
  insert, update, updateMany and delete, because every write here is a step in a
  lifecycle (a document without its object is not a document). The generated
  schema then has no `Mutation` type, so `withMutationRoot` in
  `graphql/build-schema.ts` adds an empty one for the SDL extensions to extend.
  Writes are hand-written mutations in each concept's `resolvers.ts`, applied by
  `build-schema.ts`.
- **Ids are `UUID`, not `ID`.** It is the generated scalar, and hand-written SDL
  must declare it too, or a variable will not typecheck against it.
- **Tables and columns with secrets are kept out of the schema** in `build-schema.ts`
  ([security](_agents/security.md#never)). (drizzle-graphql warns at codegen that generated inserts for both tables can
  never succeed. That is expected: every generated write is off.)

## Rules that carry weight

**One owner** ([0001](_agents/decisions/0001-one-owner.md)). Whoever sets the instance up owns it, and every
other address is refused. The gate is better-auth's
`databaseHooks.user.create.before` in `auth/better-auth.ts`, so it holds for
magic link and OIDC alike. It refuses with `FORBIDDEN` and the message "this
instance already has an owner". That is an instance-level refusal with no row to
hide, so `FORBIDDEN` is right there. **One owner is a gate at
sign-up, not an assumption in queries:** every user table carries `user_id` and
is scoped by it, so multi-user later is additive. Never read "the" user, and
never skip the scope because there is only one.

**Every table needs a `scope` entry** in `graphql/tenancy.ts`, a `RowScope` ANDed
into the SQL of every generated read; a table missing from it is visible to any
caller ([security](_agents/security.md#never)). Server-decided columns (`user_id`) go in `contextValues`.

**Report `NOT_FOUND`, never `FORBIDDEN`, for a row**, and for an id that is not a
UUID ([security](_agents/security.md#never)).

**Auth is better-auth, reached through GraphQL.** `createAuth(db, opts)` in
`auth/better-auth.ts` builds the instance, and it travels on the context
(`ctx.auth`). The only REST routes are the two legs of an OIDC sign-in.
Passwords are off. Every sign-in mutation calls `throttle` first
([security](_agents/security.md#trust-boundaries)). Links are emailed through `SMTP_URL`, and an
instance without it has no magic-link plugin at all (`sendsMagicLinks`).
nodemailer is an optional dependency, imported by the first link, and the Dockerfile
copies it in because the image omits optional packages.

**An instance with no owner is set up through a gate** (server-kit's
`createSetupGate`, built once in `index.ts`, on the instance as `auth.setupGate`).
A code is needed, `SETUP_CODE` or one made up at each start and logged, unless
`OPEN_SETUP` opens it for 15 minutes; a code wins over that. `setUp` makes the owner.
Rules that are easy to break:

- **The first account comes from `setUp` or an OIDC callback, and nothing else.** The
  kit's `setupPlugin` hook runs before this app's `refuseSecondUser`. Until then no
  link is emailed.
- **Guessing the code, and what `authConfig.setup` may say about it**, are in
  [security](_agents/security.md#trust-boundaries).
- **The owner's address is unverified**, so the setup page asks for it twice and
  `changeEmail` fixes it until a link or a provider verifies it.
- **Getting back in** is a provider, an emailed link, a link from `createSignInLink`
  (a session's, once, 15 minutes, stored as a hash, its token in the URL's fragment),
  or `recover.ts`, which makes the same link for the owner and never an account.
- Tests set up through `createTestAuth(db, { setupGate })`, which is open by default.

**Sessions are always in Postgres.** There is no `SESSION_STORE` and no
in-memory store, so a restart signs nobody out. Don't add a memory store back,
for speed or for tests: tests run on PGlite.

**OIDC comes only from pairing in the UI.** There are no `OIDC_*` env vars (the
plugin's `pinned` option is not passed, so the plugin leaves an `env` row alone, and
one written by another build is listed as `ENV` and cannot be unpaired here). A setup URL
(`<issuer>#setup=<token>&name=<name>`) is pasted on the setup page with the
setup code, or in Settings → Auth by the owner at any time. The work is
`@cubicecho/better-auth-oidc-pairing`'s (1.2), on top of `@better-auth/sso`
(server-kit's `signInPlugins` in `auth/better-auth.ts`): it registers the app by Dynamic
Client Registration (RFC 7591), keeps the provider as an `sso_providers` row,
deletes the client at the provider on unpair (RFC 7592) and forgets the row
even when the provider is unreachable. Rules that are easy to break:

- **The instance is built once, at boot, and never rebuilt.** A pairing is a row,
  which the plugin reads per sign-in, and it trusts the provider's origins (a LAN
  provider is a private host to better-auth) as the row comes and goes. Building the
  instance reads nothing, so `index.ts` calls `auth.api.listOidcProviders` once at
  boot: a bad table fails the boot, not the first sign-in.
- **Who may pair is `mayChangeSignIn` (`auth/owner.ts`)**, which the plugin asks with
  the session it reads from the request's headers: the owner, at any time; with no
  owner, whoever the gate lets in (`setupGate.as(code, …)` in `pairSso`). So a hand-written resolver hands
  `auth.api` the caller's headers, and tests send a real session
  (`createSessionToken`), not only a `userId`.
- **Anything that builds a URL gets `forwardedHeaders(ctx.origin, …)`** (`http/forwarded.ts`):
  pairing, which registers the redirect URI, and the two browser legs in `http/sso.ts`.
  With no `APP_URL` the base URL is per request, from those headers. Never check
  `instanceof Headers` ([traps](_agents/traps.md#yogas-headers-are-not-headers)).
- **Several providers, up to `AUTH_DEFAULTS.oidcMaxProviders` (5).** The GraphQL
  (`sso/resolvers.ts`, `auth/resolvers.ts`) is:
  `authConfig.ssoProviders: [SsoProvider!]!` (`providerId`, `name`, `signInPath`),
  `ssoSetup: SsoSetup!` (`providers: [SsoProviderSetup!]!` with `providerId`, `name`,
  `source: SsoSource` (`PAIRED`, `ENV`), `issuer` (null unless `canPair`),
  `redirectUri`; then `canPair`, `maxProviders`), `pairSso(setupUrl, setupCode): SsoSetup!`, `unpairSso(providerId): SsoSetup!` and
  `verifyOneTimeToken` (the plugin's `verifyOidcSignIn`). The plugin's codes map in
  `pairingError`, with the code as `extensions.reason`: `NOT_ALLOWED_TO_PAIR` and
  `SET_BY_ENVIRONMENT` are FORBIDDEN, `ALREADY_PAIRED` (the same issuer) and
  `TOO_MANY_PROVIDERS` are CONFLICT (with no owner, the kit's `SetupRefusal` instead), `NO_SUCH_PROVIDER` is NOT_FOUND, `RATE_LIMITED` is
  TOO_MANY_REQUESTS, and the other pairing failures are BAD_USER_INPUT.
- **The sign-in starts at `/api/auth/oidc-pairing/sign-in/<id>`** and comes back to
  `/api/auth/sso/callback/<id>`, the redirect URI each pairing registers. It ends on
  `/auth/sso?token=…` with a one-time token, never a session cookie.
- **Names are the plugin's for an OIDC sign-in**: `name`, else `preferred_username`, else
  the address's local part, filled in from sso's `provisionUser` just after the account
  is made. So the `user.create.before` hook leaves a blank name alone when its context's
  `path` is one of sso's (`isSsoSignIn`), and fills it with the local part only for the
  other sign-ups (a magic link asks for no name). Filling it there for OIDC too would
  lose the username.
- **The id token is not required.** Don't add a workaround here; it belongs in the
  plugin or upstream ([0022](_agents/decisions/0022-oidc-id-token-not-required.md)).
- **There is no move from the old pairing table** (`oidc_settings`). Don't bring one
  back ([0023](_agents/decisions/0023-no-move-from-oidc-settings.md)).

Details are in `cubicecho_backend` → `sso.md` and the plugin's README.

**API keys are minted only by a session.** They are better-auth's api-key
plugin, prefix `s3a_`, minted with `rateLimitEnabled: false` (the plugin's
default of ten a day starves an agent). A key cannot mint its successor or a
sign-in link, and nothing waives one ([security](_agents/security.md#never)).

**A key may be limited to buckets, and an unreadable limit reaches none**
(`api-keys/bucket-limit.ts`). The limit is the key's own `permissions`
(`{"bucket": [ids]}`), in the insert that makes the key, so a limited key never
exists without it; null is every bucket. Read it with `parseBucketLimit` from the
column, never from better-auth's parsed copy, which answers null for a limit it
cannot parse. A bucket outside the limit answers the 404 of an unknown slug. A
deleted bucket stays in the limit and matches nothing, so a key never widens.

**The app is built in one place and booted in another.** `createApp(deps)` in
`http/app.ts` returns the Express app with nothing listening. `index.ts` is the
only file that opens a port, a connection or a signal handler. That split is
what lets `http/app.test.ts` run the real app on a random port. There is no
CORS ([security](_agents/security.md#never)). Later dependencies (the storage
registry) go in through `createApp`, never as a module-level instance.

**Artifact pages have a host of their own, and nothing else answers there**
(`http/artifacts.ts`, [0024](_agents/decisions/0024-artifact-pages-on-their-own-host.md)). With `ARTIFACT_ORIGIN` set, `/a/*` is 404 on every other
host, and every other path, `/healthz` included, is 404 on that one. Any host
that isn't the content host is the app's, so LAN addresses and the image's
healthcheck keep working. Rules that are easy to break:

- **`mountArtifacts` comes before every other route in `createApp`**, just after
  `trust proxy`. A route mounted above it answers on the content host too.
- **`/a/*` never reaches the static handler**, on any host, with the variable set
  or not: its fallback would answer with the app.
- **The host is `req.host`**, so a forwarded one counts only from a hop
  `TRUST_PROXY` allows. Compare it with `isHostOf`, which preflight uses too.

**`GET /a/:id` is a document's permanent link, open to anyone who has the id**
(`documents/artifact.ts`, [0025](_agents/decisions/0025-documents-have-a-permanent-link.md)).
It streams with the content route's sender (`createDocumentSender`), which leaves
access to its caller. Presigned share links stay, as links to the raw file. Rules that are easy to break:

- **Every id that opens nothing calls `next()`**, so an unknown or malformed id, a
  pending upload and a file gone from its bucket get the one 404 in
  `http/artifacts.ts`. Don't answer a 404 of its own there. A bucket that fails is a
  502 that doesn't say why.
- **The `ETag` is the quoted sha256**, and a matching `If-None-Match` is a 304 without
  reading the bucket. A scanned file has no sha256, so it has no `ETag` and never a
  304. Don't use `req.fresh`: it ignores `If-None-Match` beside
  `Cache-Control: no-cache`, which `fetch` sends with it.
- **`Cache-Control: no-cache` on every 200, 206 and 304**, so a change shows on the
  next load.
- **An `If-Range` that isn't the `ETag` drops the `Range`**, so a resumed download
  never joins two versions.

**An artifact page runs scripts, in an anonymous origin of its own**
(`http/artifact-policy.ts`). Rules that are easy to break:

- **Never add `allow-same-origin`** to its sandbox: every page would share the content
  host's origin, or the app's when there is no `ARTIFACT_ORIGIN`.
- **`mountArtifacts` sets the policy, `nosniff` and `no-referrer` before any route
  runs**, so refusals carry them. The document route replaces the policy with one naming
  its owner's CDNs, on the 304 too, so an edited list reaches a page the browser kept.
- **A document there is `Cross-Origin-Resource-Policy: cross-origin`.** With
  `same-origin`, a page can't load a script from its own host.
- **The CDNs are `app_settings.artifact_cdn_hosts`**, written into the header as they
  are, so `isCdnHost` (`app-settings/cdn-hosts.ts`) takes bare hosts only. The app's
  copy of the check is `lib/cdn-hosts.ts`.
- `/api/documents/:id/content` keeps `SANDBOX_POLICY`, which runs no script.

**Boot waits, shutdown drains.** `prepareDatabase` runs before `migrate`: it waits for
Postgres, creates a missing database, and refuses a server older than 18 with nothing changed.
`stopOnSignals` stops accepting, drains, then closes the database. `/healthz`
answers `{ ok, version }`, and 503 while Postgres is unreachable. The image's
healthcheck reads it.

**`UNAUTHENTICATED` means the session expired.** The client drops its token on
it and goes to `/login`. A bad magic link is `BAD_USER_INPUT`, which must not
sign anyone out.

**An empty state means the server said "none", never that we failed to ask.**
`LoadState` takes the failure rung before the empty one.

**The chrome is cubeui's chrome.** That means `SidebarLayout` with a `Sidebar`,
the palette from `app/cubeui-tokens.css`, and the registry's components for
everything a page is made of. A change to how the shell looks is a change
upstream. Write cubeui the way cubeui is written:

- No `children` on its components. Nodes go in `*Slot` props, and words in
  `title`, `description`, `label` and `content`.
- An icon-only button has an `aria-label`.
- A destructive action is a `ConfirmButton` whose description says what is lost.
- Forms are TanStack Form through `useAppForm`. A `form.SubmitButton` outside
  its `<form>` submits by itself, so don't add an `onClick` that submits again.
- Colours are cubeui's token names. "Muted" is an opacity (`text-foreground/60`).

**The shell owns the sidebar; pages own their headers.** `AppLayout` wraps
everything inside `RequireAuth`, so "signed in" and "has the sidebar" cannot
drift apart. `/login`, `/auth/verify`, `/auth/sso` and `/auth/link` are a
`CenteredCardLayout` each. Adding a screen means a route in `main.tsx` and an
entry in `NAV_ITEMS`. The shell's height, the theme script and full-width padding
are easy to break: read [traps](_agents/traps.md) first.

**Settings sections are tabs in the query string** (`?tab=`), a `Link` per tab,
so a section can be linked and survives a reload. An unknown tab opens the
first. The tabs are Buckets, Share links, MCP, General, Auth, API keys and
Appearance, defined in `lib/settings-tabs.ts` (not the route, so a component the
route renders can link to a tab). Link to one with `settingsLink(tab)`. **The theme is
chosen only on Appearance** (the card picker); the sidebar, the bar and page
headers carry no theme picker. The sign-in pages keep their compact one, since
nobody signed out can reach Settings.

**Buckets are rows, each with its own connection.** One instance mixes
accounts and providers (AWS S3, MinIO, RustFS, Backblaze B2 side by side).
Providers are only presets (`buckets/presets.ts`) that fill the form; there is
no Cloudflare R2 preset. Rules that are easy to break:

- **Secrets are sealed** by `core/secrets.ts` (AES-256-GCM, a purpose bound in as
  AAD; [security](_agents/security.md#secrets)).
- **The `StorageRegistry` caches by bucket id only**, never by provider or
  endpoint, and every bucket write calls `invalidate`. It is injected through
  `createApp` and read from the context, so tests hand in the in-memory backend
  (`__tests__/memory-storage.ts`).
- **Two clients per bucket**, because a signature covers the host: `endpoint`
  for the server, `public_endpoint` for signing share links and MCP upload URLs.
- **Clients send checksums only when required**, and a single-key delete is
  `DeleteObject` ([traps](_agents/traps.md#the-sdks-default-checksums)).
- **`testBucket` runs before every save** that changes the connection: head
  bucket, put, get, share link (presign on `public_endpoint` and fetch), delete.
  A failure before the share link refuses the save with `BAD_USER_INPUT` and
  `extensions { reason, step, errorCode }`. The share-link step is only a
  warning. The delete always runs once the put passed, so a probe is never left
  behind.
- **Slugs are unique across the instance**, because they name the MCP endpoint.
  A taken slug is `CONFLICT`, including when two saves race for it.
- **There is no default bucket.** Every upload names its bucket: an MCP
  client by its endpoint (`/mcp/b/:slug`), the app by the bucket the owner
  picks. Don't add one back to save the app a choice; the upload panel
  preselects instead (the bucket open in the tree, the only one, or the last
  used, remembered in the browser).

**A document is `pending_upload` until its bytes are in the bucket.**
`createDocumentUpload` makes the row; `PUT /api/documents/:id/content` streams
the body through lib-storage, counting and hashing it, and only a body of
exactly the declared size becomes `ready` (sha256 set, in one transaction
guarded on `pending_upload`). Any other ending (short, long, storage failure,
client gone) aborts the multipart upload and deletes the object and the row.
The sweeper (`documents/sweep.ts`, started only in `index.ts`) drops pending
rows idle past `UPLOAD_DEFAULTS.pendingTtlMinutes`, and any object at their
key, which is also how an MCP `create_upload` that never completes is cleaned
up. After those it prunes old versions, below. Making a row ready is `markReady` (`documents/versions.ts`) and restarting its sweep clock is
`claimPending` (`documents/rows.ts`), for the PUT route and MCP alike. Lists show `ready` only.
Object keys are `<uuid>-v<n>-<ascii filename>` at the bucket's top level. The size
limit is the owner's `app_settings.max_upload_bytes`, read by both
`createDocumentUpload` and the PUT (a limit lowered in between refuses the PUT
with 413), and never past `UPLOAD_DEFAULTS.maxUploadBytes`
([constraints](_agents/constraints.md#fixed)). The upload panel reads the
limit from the server (`lib/upload-limit.ts`); don't write a number into the
app.

**A document has versions, and its own columns copy the live one**
([0025](_agents/decisions/0025-documents-have-versions.md)). `document_versions` holds each version's key, size, type and
hash; `documents.live_version_id` names the one served, null exactly while the
document is pending. Rules that are easy to break:

- **`documents.object_key`, `size`, `sha256` and `content_type` are written only
  with the live version's row, in one transaction** (`documents/versions.ts`, and
  the mover's `switchOver` and `switchBack`), the document's row first. Readers use
  the document's columns and need no join.
- **Every document gets its version 1 as it is made**, through `insertDocuments`.
  Never insert into `documents` directly; tests use `insertDocument` in `helpers.ts`.
- **A document's row is deleted only while every version it has is at a key already
  deleted** (`deleteEmptiedDocument`): an update can go live, or a re-key can move a
  version, while `documents/delete.ts` deletes the objects.
- **What acts on a document's objects acts on every version's**: a re-key, a
  delete, a link's state and the keys a scan passes over. A move takes only a
  document with one version, CONFLICT otherwise.

**The sweeper prunes the versions past `app_settings.keep_versions`**
(`documents/prune.ts`, [0028](_agents/decisions/0028-old-versions-are-pruned-in-two-steps.md)).
0 keeps every version and is the default. Rules that are easy to break:

- **Stamp, then object, then row.** `pruned_at` is set under the document's row lock on
  versions that aren't live. The row goes only after its object, guarded on the key it was
  read at, so a refused delete or a re-key meanwhile leaves it for the next sweep.
- **A stamped version is on its way out, not gone.** The `documentVersions` scope hides it and
  `makeVersionLive` refuses it, and anything new that makes a version live must too. What
  acts on objects or keys (a re-key, a delete, a scan, a link's state, a move's
  one-version rule, the next version's number) still counts it.
- **A version under `VERSION_DEFAULTS.pruneMinAgeMinutes` old is neither pruned nor counted**
  unless it is live: it may be an update whose bytes are still arriving, or that fails.

**`app_settings` is one row per account, unique and scoped by `user_id`.** It is
"the instance's settings" only because there is one owner; it has a `scope`
entry and a `contextValues.userId` like any table, so the tenancy test covers
it and a second account would get its own. better-auth's `user.create.after`
makes the row (`ensureAppSettings`), a migration made one for every account
that predates the table, and `readAppSettings` makes it if it is somehow gone,
so no path depends on the hook. Its columns' defaults are
`APP_SETTINGS_DEFAULTS` in `db/src/defaults.ts`; the bounds every value is
checked against are in `core/defaults.ts` (`UPLOAD_DEFAULTS.min/maxUploadBytes`,
`SHARE_LINK_DEFAULTS.min/maxExpiryHours`, `ARTIFACT_DEFAULTS.maxCdnHosts`, `VERSION_DEFAULTS.maxKeepVersions`) and reach
the app through `appSettingsLimits`. A new setting is a column, a bound in a defaults group,
and a field on `updateAppSettings`, never an env var. The cache keys
`AppSettings` by `userId` (`TYPE_POLICIES` in `lib/apollo.ts`), so select it.

**Share links are presigned GETs on the bucket's `public_endpoint` ([0005](_agents/decisions/0005-share-links-are-presigned-on-the-bucket.md)), and
the bucket, not this database, decides whether one opens.**

- `createShareLink` (`share-links/create.ts`, shared with MCP through its
  `createdBy`) signs with `Storage.presignGet`: `inline` for `view`,
  `attachment` with the filename for `download`, and the document's content
  type. Only a `ready` document (CONFLICT otherwise). A permission or expiry
  left out takes the owner's `app_settings` default. The expiry is a whole
  number of hours from `SHARE_LINK_DEFAULTS.minExpiryHours` to
  `maxExpiryHours` ([constraints](_agents/constraints.md#fixed)): BAD_USER_INPUT otherwise. There is no
  "never".
- The URL is sealed with `SecretPurpose.ShareLinkUrl` and read back only by
  `ShareLink.url` for the owner, which answers null (not an error) once
  `BETTER_AUTH_SECRET` has changed.
- `ShareLink.state` is worked out, never stored: **revoked** when the link's
  `object_key` is no longer any version's of its document, else **expired** past
  `expires_at`, else **active**. Another version going live revokes nothing; pruning a version revokes its links. Revoked wins, so a revoked link never turns
  "expired" later.
- `deleteShareLink` removes the row only. The URL keeps working until it
  expires, and the UI calls it "Remove from list" and says so.
- **Revoking every link on purpose means the object leaves its key: `rekeyDocument`, or a move to another bucket.** A re-key's order matters
  (`documents/rekey.ts`): copy to `objectKeyFor(newUuid, number, filename)`, then move
  the row (guarded on the old key, so a racing re-key or delete answers
  CONFLICT and the copy is deleted), then delete the old object. Copy first so
  the row never names an empty key; the delete last. If the bucket refuses that
  delete the old links still work, so the move is undone (row back to the old
  key, copy deleted) and STORAGE_ERROR says so: a link shown as
  revoked must really be dead. Every version is re-keyed this way, one at a time, the live one
  first, passing over one that isn't live and has nothing at its key; when a later one fails, the message says some links were already revoked. A scanned file leaves the owner's key for an
  app-made one, and the confirm says so. Copies past `COPY_DEFAULTS.maxSingleCopyBytes`
  go in parts ([constraints](_agents/constraints.md#fixed)).
- Rotating a bucket's access key kills every link signed with it; the bucket
  form warns when the key changes on edit.

**Moving a document to another bucket is a background job with a row**
(`documents/mover.ts`, `document_moves`). `moveDocument` records the row, queues
the work and answers at once; the app polls `Document.move`, which is null once
the move is over, and `failed` (with why) until it is dismissed or tried again.
Rules that are easy to break:

- **The row comes before the first byte** and names both objects, so a restart
  knows what to delete. `recover` runs at boot and on a timer: an unfinished copy
  is deleted, and a move whose document had switched is finished.
- **The order is the re-key's**: copy, switch the row, delete the old object,
  and go back if that delete is refused, since the old links still work. The
  switch changes the move, the document and its version in one transaction, guarded on the
  move's state and the document's old bucket and key, so a re-key or a delete
  meanwhile fails the move and the copy is dropped.
- **Bytes always stream through the server**, even within one account, and must
  match the document's size and, when it has one, its sha256. A scanned file
  gains its sha256 and an app-made key.
- **Every step moves the state on with a guarded update** (`advance`). Don't
  write the state any other way. A move this process owns is in `owned` from
  before its row exists, and recovery leaves it alone.
- **Nothing else may take a moving object for its own**: a scan passes over both
  ends of a move, and `deleteBucket` is CONFLICT while one is running.
- A process killed outright can leave an unfinished multipart upload at the
  provider, as any upload can. It is not an object, and a lifecycle rule clears it.
- There is no MCP tool for it: an endpoint never learns about another bucket.

**A scan makes the files already in a bucket documents, where they are.**
`scanBucket` (`documents/scan.ts`) lists the bucket a page at a time and adds
a `ready` row for each key no document has a version at: filename is the key's last
segment, title the key without its extension, type guessed by `mrmime`, no
sha256. It never reads, moves or renames an object. Folder markers (`…/`) and
the bucket test's probe are passed over; a key with control characters or a
too-long name is skipped and reported. The unique `(bucket_id, object_key)`
index with `ON CONFLICT DO NOTHING` makes a repeat or a racing scan add
nothing twice. One scan adds at most `SCAN_DEFAULTS.maxImports`, then says
`truncated`; the next carries on. A key with a `/` in it is still shown flat
([0008](_agents/decisions/0008-tags-in-postgres-and-no-folders.md)). Deleting a scanned document deletes the owner's object, as for any
document.

**MCP is one endpoint per bucket, `/mcp/b/:slug`** (`mcp/`), stateless
Streamable HTTP with a server per request, on one door (`createMcpDoor`, built
from the kit's `/mcp`, which re-exports mcp-host — installed as the kit's peer,
never imported directly) that serves 2026-07-28 clients and 2025-era ones on the
same URL ([constraints](_agents/constraints.md#targets)). index.ts builds the door and closes it on shutdown, before the
database. The kit's gate (`createMcpGate`) checks the key, then the route checks
the bucket, and hands both to the door through a `WeakMap` keyed on the request;
the door keeps one `createMcpServer` factory per set of instructions. Every MCP
test runs on both eras (the kit's `/testing` `bothEras()`). Rules that are easy
to break:

- **The key first, then the bucket** ([security](_agents/security.md#trust-boundaries)). The key the
  kit's gate (`createMcpGate`, secure mode, no announcing) resolved rides on the
  request (`mcpCaller`), so the route reads it instead of checking it twice.
- **One scope rule.** Every document an MCP tool reads goes through `inBucket` in
  `mcp/access.ts`. A document elsewhere answers the same `NO_SUCH_DOCUMENT` as a
  missing one. Add a query there, never beside it.
- **Every tool re-reads the bucket row** (`currentBucket`), so switching MCP off
  or making it read-only holds from the next call. Write tools are registered
  only when the bucket is `mcp_writable` as the request arrives, and each still
  calls `requireWritable`. `setBucketMcp` refuses writable while off.
- **A tool failure is a result** (`isError` with a message the model can act
  on), never a transport error. Results are JSON, as text and as
  `structuredContent`.
- **Uploads reuse the app's lifecycle.** `upload_document` and `create_upload`
  make the row with `createPendingDocument` (so the owner's upload limit holds);
  `create_upload` also caps at `MCP_DEFAULTS.maxPresignedPutBytes`
  ([constraints](_agents/constraints.md#fixed)). The presigned PUT (`Storage.presignPut`) is signed for
  `public_endpoint` with `content-type` and `content-length` in the signature
  ([traps](_agents/traps.md#the-presigner-leaves-upload-headers-unsigned)). `complete_upload` heads the
  object, refuses (and removes) a size mismatch, hashes it once and calls
  `markReady`; on a ready document it answers it again.
- **An update is a new version, and goes live only over the one it was made from**
  (`mcp/updates.ts`). `claimVersion` adds the row, which holds the key, before the PUT;
  `makeVersionLive` switches the document after it. Both take the document as it was read
  and refuse once its live version or bucket has changed. Discarding a version drops its
  row before its object: the foreign key refuses a live one, so its bytes are never deleted.
  The object is at the key the dropped row held, which a re-key may have changed since the claim.
- **`liveVersion` goes by the row whose bytes are answered** (`bucketVersionNumbers`), never
  by what is live now: a newer number beside older text would let an agent overwrite a
  change it never saw. A stale `baseVersion` is an `isError` result with `code: CONFLICT`
  and the live text.
- **Tags are named, not picked.** `upload_document` and `create_upload` take
  `tags`, and `tag_document` (a write tool) `add` and `remove`, all by name,
  matched ignoring case; a name the owner has no tag for is made
  (`ensureTagsNamed`, which finds rather than refuses a name made alongside). The
  names are checked before anything is stored. `list_documents` filters by
  `tags` with `match: 'any' | 'all'`, `list_tags` answers the tags on a
  document in this bucket and the ones on no document at all, with how many ready
  documents here carry each; a tag used only in other buckets is left out, so an
  endpoint never learns about a bucket it cannot see, and every document a tool answers carries `tags`. The tag
  reads are in `access.ts`, under `inBucket`, like every other.
- **Text uploaded inline is stored as UTF-8**, so a text type with no charset
  gets `; charset=utf-8` (`mcp/content-types.ts`).
- **Links come from `createShareLink`** with `ShareLinkCreator.Mcp`; a `share`
  that leaves a field out takes the `app_settings` default. Every write tool's
  description tells the agent to hand over `shareLink.url` and its expiry; that
  text is how an agent learns to.
- **The limits move together**: `HTTP_DEFAULTS.mcpBodyLimitBytes` stays above
  `MCP_DEFAULTS.inlineUploadBytes` (with room for JSON escaping), and
  `uploadUrlTtlMinutes` below `UPLOAD_DEFAULTS.pendingTtlMinutes`, so nothing
  reaches a key after its row was swept. A test checks both.
- **The acceptance test** (`__tests__/mcp/mcp.integration.test.ts`) is the goal
  against a real RustFS: upload with tags and a share, list by those tags, open
  the link with no credentials, a binary file through `create_upload`, a plain `fetch` PUT and
  `complete_upload`, then a re-key and a 404. It is skipped unless
  `S3AM_IT_ENDPOINT` is set, and deletes every object it makes. CI's
  `integration` job runs it (see "CI proves the real bucket" below).
- Settings → MCP (`mcp-settings`) shows each bucket's switches, its endpoint
  from the browser's origin (`lib/mcp.ts`, kept in step with `MCP_ROUTE` by
  hand) and a `claude mcp add --transport http <slug> <url> --header
  "Authorization: Bearer …"` command. `--header` is variadic, so it stays after
  the name and URL. Vite proxies `/mcp` in dev.

**Tags are the owner's, kept in Postgres, never as S3 object tags** ([0008](_agents/decisions/0008-tags-in-postgres-and-no-folders.md)).
`tags` holds the name and a `#rrggbb` colour; `document_tags` links a tag to a
document and carries the owner's `user_id` like every table, so both have a
`scope` entry. Rules that are easy to break:

- **The name rules live in `tags/names.ts`, for GraphQL and MCP alike.** A name
  is trimmed, at most `TAG_DEFAULTS.nameMaxLength`, and unique to its owner
  ignoring case: the unique index is `(user_id, lower(name))`. A taken name is
  `CONFLICT`, from the check or, when two saves race, from the index
  (`isUniqueViolation`, `core/postgres-errors.ts`). A tag may change the case of
  its own name. A tag made with no colour gets one of `TAG_DEFAULTS.palette`,
  picked by its name. Don't check a name anywhere else.
- **Links go with either side.** Both foreign keys cascade: deleting a tag
  takes it off every document (the confirm says how many), and deleting a
  document, or forgetting a bucket's, takes its links.
- **Another user's tag or document is `NOT_FOUND`, and nothing changes.**
  `setDocumentTags` and `bulkTagDocuments` check every id first
  (`ownTagIds`, `ownDocumentIds` in `tags/tagging.ts`) and write in one
  transaction. A tag in both `add` and `remove` is `BAD_USER_INPUT`.
- **Counts are generated.** `Tag.documentsAggregate(where: { status: { eq: ready } })`
  is how many documents carry a tag, through the `.through()` relation.
  A relation *filter* through it (`documents(where: { tags: … })`) works too, and
  a test holds it to the owner's own tags, but the app has no use for one: the
  documents list filters the tags the `Library` query already has.
- **The documents list's filters are the URL** (`lib/document-filters.ts`):
  `?bucket=<slug>&tags=<id>,<id>&match=all&q=<title>&type=<content type>`. A
  filter back at "everything" leaves the URL, and an id or slug that names
  nothing filters nothing. A tag's row on `/tags` links to the list filtered to
  it (`tagDocumentsPath`).
- **Every tag edit is a form in a dialog** (`tag-form-dialog`); the picker
  (`tag-picker`, a `Combobox multiple`) is the only place a tag is made without
  one, by typing a name no tag has. A document's picker shows a pick at once and
  saves one change after another, so a second pick never undoes the first.
- **Colours go through the colour helpers.** A chip is `Badge` with the tag's
  colour and `readableTextColor` for its ink; a dot is `ColorDot`. Never a
  palette class.
- A tagging mutation answers the documents with their `tags { ...TagFields }`,
  which updates them in the cache everywhere; it refetches `TAG_QUERIES` for the
  counts. A tag renamed, recoloured or deleted refetches `LIBRARY_QUERIES` too.

**The content routes are same-origin and must stay safe as such.**
`/api/documents/:id/content` is served from the app's own origin, so an uploaded
file could otherwise run script as the app. `GET` takes a `?t=` from
`Document.contentUrl` because `<img>`, `<iframe>` and `<video>` cannot send
headers. What each method accepts and which headers every response carries are in
[security](_agents/security.md#trust-boundaries).

**The bucket tree starts collapsed and stays the owner's.** `bucket-tree` passes
`defaultOpen={[]}` to cubeui's `FileTree` (whose default is `"all"`). Nothing
opens a bucket but a press: not a reload, an upload, or a document page. A
bucket the owner opened stays open through a refetch. Expansion is not saved.
Stories cover all three. The tree and the documents list share the `Library`
query; anything that adds or removes a bucket or document refetches it
(`LIBRARY_QUERIES`).

**From `@cubicecho/server-kit` come** `/auth`'s sign-in plugins, setup gate and
sign-in links, `/auth-mode`'s `AuthMode`, `/http`'s `createStaticHandler` (404 for
a hashed file that is gone, never `index.html`, which a cache would keep for a
year; 500 for a file it cannot read), `/db`'s `prepareDatabase`, `/rate-limit`'s
sliding-window limiter, `/columns`' `id()`, `/mcp`'s door and key gate
(`createMcpServer`, `createMcpHttpHandler`, `createMcpGate`, `mcpCaller`,
`refuseJsonRpc`) with the re-exported mcp-host types, and `/testing`'s schema
checks and MCP era helpers (`bothEras`, `connectModern`). The rest is still this
repo's own.

**Postgres 18 or later** ([constraints](_agents/constraints.md#fixed)). The compose
files, CI and PGlite move together. The data volume
mounts at `/var/lib/postgresql` and **keeps its name across majors**
([0018](_agents/decisions/0018-postgres-volume-keeps-its-name.md)).

**Images go to GHCR, and nowhere else** ([0015](_agents/decisions/0015-images-on-ghcr-only.md)).
Every compose file and the README name `ghcr.io/cubicecho/s3-artifacts-mcp`.
`docker-compose.quickstart.yml` is a published artifact (the README links its
raw URL on `main`). It pulls `:${S3AM_VERSION:-latest}` and never grows a
`build:` key. Its header comments are install instructions, and the README's
Quickstart walks the same steps, so an env change there changes both.

**CI proves the real bucket, and refuses to skip it.** The `integration` job
starts `docker-compose.dev.yml`'s RustFS (`up -d rustfs`, then
`run --rm rustfs-init` for its two buckets, the second to move documents to), sets the `S3AM_IT_*` variables to it
and runs `npm run test:integration` with Vitest's JSON reporter. A suite with no
`S3AM_IT_ENDPOINT` skips itself and passes, so the next step fails the job
unless every `server/src/__tests__/**/*.integration.test.ts` file ran and every
test in it passed, none skipped or todo. A new integration file only has to
match that name; it needs a real bucket to have run, never an in-memory one
([0016](_agents/decisions/0016-integration-job-fails-on-a-skip.md)).

**The runtime image installs with `--omit=dev --omit=optional`**
([0017](_agents/decisions/0017-runtime-image-omits-optional-packages.md)). A runtime dependency that
needs an optional package would lose it: check the lockfile before adding one, and
`docker run --rm --entrypoint ls <image> node_modules` after.

## Stories are the frontend tests

The rules are in `cubicecho_frontend` → `testing.md`. What is particular here:

- **Stories live next to the component**, so a component and the story claiming
  it works change in the same diff. **Nothing under `components/ui/`**: cubeui
  has its own Storybook.
- **Mock servers live in `components/domain/*-fixtures.ts`**: `bucketServer`
  (its `mcpCalls` records `setBucketMcp`),
  `documentServer` (its `moveDocument` finishes, or fails as asked, at the next poll), `shareLinkServer`, `sharingServer` (documents and
  links over one list, so a re-key moves the document the page shows),
  `tagServer` (tags over another server's documents, whose `tags` are its own
  objects, so a rename shows on every document), `taggingServer` (documents
  and tags together) and `ssoServer` (OIDC providers, with an `SsoCaller` that
  plays the owner, a new instance with each kind of setup, or a stranger; `setUp` takes `SETUP_CODE`). `mergeResolvers` lays one over another. Every document
  fixture has `tags`, since `Library` asks for them.
- **There are two ways to give a story a server**, under
  `parameters.apolloClient` (`app/.storybook/graphql.tsx`). `mocks` is Apollo's
  `MockedProvider`, for when the request is the subject. `resolvers` is a
  `graphql-mocks` server over `app/src/__generated__/schema.graphql`, for when
  the page is the subject, and it is the one that catches schema drift. Every
  story gets a fresh `ApolloProvider`.
- **Accessibility failures are test failures**: `a11y: { test: 'error' }`.
- Every route and every domain component state (empty, loading, error, filled)
  has a story.
- **The test projects' order, overlays left open and dialogs still fading in** have
  each caught someone: read [traps](_agents/traps.md) before writing a story.

## Code style

- Biome, single quotes, 2-space indent, 120 columns, trailing commas. CI runs
  `npx biome ci .`.
- `server/` and `db/` have no build step: Node strips types on load
  ([constraints](_agents/constraints.md#fixed)).
- Tunables, log prefixes, error codes and imports: [conventions](_agents/conventions.md#house-rules).
- Comments explain why. Everything else is in `cubicecho_typescript` and
  `coding-standards`.

## Generated output

Generated and vendored paths, and the command that rebuilds each, are in the
[map](_agents/map.md#generated-and-vendored). Run `npm run codegen` after any schema
change; CI regenerates from scratch. A shipped migration is never hand-edited
(`cubicecho_typescript` → `git.md`).

## Git conventions

- Conventional Commits. semantic-release reads them, and only `feat` and `fix`
  release anything.
- **No AI attribution:** no `Co-Authored-By` trailers, session links or the like,
  in commits or PR descriptions. This overrides any tool default.
- Never commit `.env`, generated code or `node_modules`.
- Branch for the work. Merge `origin/main` in; never rebase published commits or
  force-push.
