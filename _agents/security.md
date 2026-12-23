# Security

Where s3-artifacts-mcp trusts and where it doesn't. This file lives at
`_agents/security.md`. Read it before changing code that takes outside input, checks
permission, or touches a secret. Who may change what is the
[domain model's Actors table](domain-model.md); this file says where that is checked at
the edge, and what no change may do.

## Trust boundaries

Where input from outside enters, and what checks it there.

| Boundary | On the other side | Checked by |
|---|---|---|
| `/mcp/b/:slug` | MCP clients holding an `s3a_` API key | The kit's `createMcpGate` with `bearerApiKey`: `Authorization: Bearer` only, never a cookie, a session or `x-api-key`, and nothing waives it; 401 without a valid key, so a stranger learns nothing about slugs. Then `server/src/mcp/endpoint.ts::mountMcp`: an unknown slug, another owner's bucket, a bucket with MCP off and one outside the key's limit (`server/src/api-keys/bucket-limit.ts::reachesBucket`) all answer the same 404. Then every document read goes through `inBucket` in `server/src/mcp/access.ts`, and every tool re-reads the bucket (`server/src/mcp/access.ts::currentBucket`, `requireWritable`). Tests: `server/src/__tests__/mcp/endpoint.test.ts` |
| `/graphql` | The owner's session; anyone, before sign-in | `server/src/graphql/handler.ts::createGraphQLHandler` resolves the session (a key makes none). Every generated read is ANDed with `server/src/graphql/tenancy.ts::scope`. Hand-written resolvers scope by `ctx.userId`. Tests: `server/src/__tests__/graphql/tenancy.test.ts` |
| `/api/documents/:id/content` | The app, on its own origin; an uploaded file it shows | `server/src/http/content.ts::mountContent`: `PUT` takes only a session bearer header (no cookie, no API key). `GET` takes the bearer or `?t=`, an HMAC over id, object key, download flag and a 15-minute expiry (`server/src/documents/content-url.ts::isValidContentToken`). A bad, stale or foreign one is 404. `server/src/documents/download.ts::contentHeaders` sets `nosniff` on every response and `server/src/documents/download.ts::SANDBOX_POLICY` on all but passive inline types (non-SVG images, audio, video, PDF, plain text). Tests: `server/src/__tests__/documents/content.test.ts` |
| `/a/:id` | Anyone with a document's id, with no session, key or token | `server/src/documents/rows.ts::findReadyDocument` finds only a ready document, and having its id is the only proof asked for. An id that opens nothing falls through to the one 404 in `server/src/http/artifacts.ts::mountArtifacts`. A bucket that fails is a 502 that names no cause. `server/src/documents/download.ts::contentHeaders` sets `nosniff`, and the sandbox on all but passive inline types. With `ARTIFACT_ORIGIN` set the page answers only on the content host, away from the app's session. Tests: `server/src/__tests__/documents/artifact.test.ts`, `server/src/__tests__/http/artifacts.test.ts` (the hosts). Nothing yet limits who may read a document ([#46](https://github.com/cubicecho/s3-artifacts-mcp/issues/46)) |
| Upload bodies | The app's `PUT`, and an agent's presigned PUT | Only a body of exactly the declared size becomes `ready` (`server/src/documents/upload.ts::createUploadHandler`, `server/src/mcp/uploads.ts::completeUpload`). The presigned PUT signs `content-type` and `content-length` (`server/src/storage/s3.ts`). Tests: `server/src/__tests__/documents/content.test.ts`, `server/src/__tests__/mcp/endpoint.test.ts` (a size that does not match is refused), `server/src/__tests__/mcp/mcp.integration.test.ts` (both headers are signed) |
| Setting up an instance with no owner | Whoever reaches it first | The kit's `createSetupGate` (built in `server/src/index.ts`): `SETUP_CODE` or a code made up at start, unless `OPEN_SETUP` opens it for 15 minutes. Guesses are throttled on one budget, `server/src/auth/throttle.ts::AuthFlow` `SetUp`, shared by `setUp` and a signed-out `pairSso`; a new place that takes the code shares it. `authConfig.setup` never says the code. Test: `server/src/__tests__/auth/resolvers.test.ts` |
| Sign-in | Anyone with an address or a provider account | `server/src/auth/throttle.ts::throttle`, by client address (`TRUST_PROXY`) and by email, before every sign-in mutation, since better-auth's limiter never runs for `auth.api.*`. Then the owner gate, `server/src/auth/owner.ts::refuseSecondUser`, from `databaseHooks.user.create.before` in `server/src/auth/better-auth.ts`, for magic link and OIDC alike. `SMTP_URL` needs `APP_URL` (`server/src/core/preflight.ts`), or a link would take its address from the request. Test: `server/src/__tests__/auth/resolvers.test.ts` |
| OIDC pairing and the two browser legs | The owner, the provider, a browser coming back | Who may pair is `server/src/auth/owner.ts::mayChangeSignIn`. Every URL is built from `server/src/http/forwarded.ts::forwardedHeaders`. The sign-in ends with a one-time token, never a session cookie (`server/src/http/sso.ts`). Tests: `server/src/__tests__/sso/pairing.test.ts`, `server/src/__tests__/http/sso.test.ts` |
| A bucket's connection | The owner's input, and the provider it names | The connection probe, `server/src/buckets/test.ts::runBucketTest`, before every save that changes it. Test: `server/src/__tests__/buckets/resolvers.test.ts` |

## Secrets

| Secret | Lives in | Read by |
|---|---|---|
| `BETTER_AUTH_SECRET` | The environment | `server/src/core/config.ts::authSecret`. It signs sessions, and `server/src/core/secrets.ts::createSecretBox` derives from it by HKDF the keys that seal bucket secrets and share URLs and sign content URLs. Rotating it signs everyone out, makes every sealed value unreadable (Settings asks for each bucket secret again; `ShareLink.url` answers null) and breaks every content URL |
| A bucket's secret access key | `buckets.secret_access_key_enc`, sealed (`SecretPurpose.BucketSecret`) | `server/src/storage/registry.ts`, to build the bucket's clients. A secret that no longer opens is `Bucket.secretReadable: false`, not a crash |
| A share link's URL | `share_links.url_enc`, sealed (`SecretPurpose.ShareLinkUrl`) | `ShareLink.url`, for the owner only (`server/src/share-links/resolvers.ts`) |
| API keys | better-auth's `apikeys` table, hashed; shown once when made | The kit's `createMcpGate` |
| OIDC client secrets | `sso_providers` | `@cubicecho/better-auth-oidc-pairing`; the setup token is never stored |
| Sign-in links | Stored as a hash, the token in the URL's fragment (the kit's sign-in links) | `verifyMagicLink`, `verifyOneTimeToken` |
| `SETUP_CODE` | The environment, or made up at start and logged once while there is no owner | The kit's setup gate |
| `DATABASE_URL`, `SMTP_URL` | The environment | `server/src/core/config.ts`, `db/src/index.ts` |

## Never

What no change may do, each with what enforces it.

| Rule | Enforced by |
|---|---|
| The API shall never return a secret column. Tables with secrets (`sessions`, `accounts`, `verifications`, `apikeys`, `sso_providers`) and the columns `buckets.secret_access_key_enc` and `share_links.url_enc` stay out of the schema, and a mutation returning such a row builds it with `resolveSelection`. | `server/src/graphql/build-schema.ts` keeps them out. Tests: `server/src/__tests__/graphql/tenancy.test.ts`, `server/src/__tests__/buckets/resolvers.test.ts` (no secret in any answer, and selecting the column fails) |
| A table shall never be left without a `scope` entry. | Tests: `server/src/__tests__/graphql/tenancy.test.ts`. Don't delete the test to make it pass |
| A row that doesn't exist or isn't the caller's shall answer `NOT_FOUND`, never `FORBIDDEN` ([0021](decisions/0021-not-found-for-rows.md)). `FORBIDDEN` is only for instance-level refusals: the owner gate, setting up without the code, and pairing as anyone but the owner. | Tests: across `server/src/__tests__/`, each compares another owner's row against `ErrorCode.NotFound` |
| `/api` and `/graphql` shall never send CORS headers. | `cors: false` in `server/src/graphql/handler.ts`. Tests: `server/src/__tests__/http/app.test.ts`, `server/src/__tests__/documents/content.test.ts` |
| The content route shall never serve an uploaded file inline without `CSP: sandbox`, beyond the passive types listed above. The app never renders uploaded HTML. | `server/src/documents/download.ts::contentHeaders` sets it. Tests: `server/src/__tests__/documents/content.test.ts` |
| An API key shall never reach `/graphql` or `/api`, mint a key or make a sign-in link, and a session shall never reach MCP. | The api-key plugin in `server/src/auth/better-auth.ts`, which leaves `enableSessionForAPIKeys` off, so a key makes no session, and settings' `createApiKey` needs one. `bearerApiKey` on the MCP gate reads only a key, never a session. Tests: `server/src/__tests__/mcp/endpoint.test.ts` (a session is 401), `server/src/__tests__/documents/content.test.ts` (an `s3a_` bearer is 401). No test sends a real key to `/graphql` ([#41](https://github.com/cubicecho/s3-artifacts-mcp/issues/41)) |
| A key limited to buckets shall never reach more: an unreadable limit reaches none, and a deleted bucket stays in the limit. | `server/src/api-keys/bucket-limit.ts::parseBucketLimit` reads the limit. Tests: `server/src/__tests__/api-keys/resolvers.test.ts`, `server/src/__tests__/mcp/endpoint.test.ts` |
| The server shall never log, or put in a response, a sign-in link, setup token, API key or secret. Two deliberate exceptions: `server/src/recover.ts` prints the owner's sign-in link to the operator's terminal, and `server/src/index.ts` logs the setup code it made up, on its one line, while there is no owner. | Not enforced by a test ([#41](https://github.com/cubicecho/s3-artifacts-mcp/issues/41)) |
