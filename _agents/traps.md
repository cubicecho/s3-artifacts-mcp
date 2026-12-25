# Traps

Things in s3-artifacts-mcp that have already caught someone. This file lives at
`_agents/traps.md`. Read the entries for the area you are about to change. When the code
is fixed so a trap can no longer happen, remove its entry.

## The browser is not in a secure context

- **Symptom:** works in dev, then `crypto.randomUUID is not a function`, or a copy button
  that does nothing, on a real instance.
- **Cause:** a self-hosted instance is reached over plain HTTP at a LAN address, where
  `crypto.randomUUID`, `crypto.subtle` and `navigator.clipboard` are undefined. Vite serves
  on `localhost`, which is a secure context, so dev never shows it.
- **Avoid it by:** using `app/src/lib/id.ts::clientId` in place of `crypto.randomUUID()`,
  and feature-checking the rest.
- **Where:** `app/src/lib/id.ts`, and anything in `app/src/` that touches `crypto` or
  `navigator.clipboard`.

## `PageLayout width="full"` pads nothing

- **Symptom:** a full-width page's content touches the edges.
- **Cause:** cubeui's chassis puts `px-4` on the body only with the `page` and `prose`
  columns.
- **Avoid it by:** passing `app/src/lib/page.ts::FULL_WIDTH_BODY` in `contentClassName` on
  every full-width page.
- **Where:** `app/src/lib/page.ts`, `app/src/routes/`.

## The page grows instead of scrolling

- **Symptom:** a long page pushes the whole shell taller, and `PageLayout`'s body never
  scrolls.
- **Cause:** the shell needs `h-svh`, and every flex ancestor between the shell and the
  page needs `min-h-0`; without either, flex children grow to their content.
- **Avoid it by:** keeping both when changing the shell or wrapping a page.
- **Where:** `app/src/components/layouts/app-layout.tsx`.

## Dark mode flashes white on load

- **Symptom:** every load in dark mode starts white for a frame.
- **Cause:** the theme was applied in React, after the first paint.
- **Avoid it by:** leaving the theme to the inline script in `app/index.html` (cubeui's
  `THEME_PRE_PAINT_SCRIPT`), pasted whole.
- **Where:** `app/index.html`.

## An added field without `id` in the query

- **Symptom:** a hand-written field on a generated type (`Bucket.secretReadable`,
  `Document.contentUrl`) answers `BAD_USER_INPUT`.
- **Cause:** drizzle-graphql adds the primary key to the selection only when a query names
  no column, so the field's resolver gets a parent without `id`.
- **Avoid it by:** reading the id with `server/src/graphql/parent-id.ts::parentIdOf` in any
  new added field, and always selecting `id` in the app.
- **Where:** `server/src/graphql/parent-id.ts`.

## Biome moves the preflight import

- **Symptom:** a misconfigured instance fails with a stack trace from the db package
  instead of preflight's one `[preflight]` sentence.
- **Cause:** `import './core/preflight.ts';` must run before
  `@cubicecho/s3-artifacts-mcp-db` is imported, and Biome's import sort reorders it unless a
  blank line follows it.
- **Avoid it by:** keeping it first, followed by a blank line.
- **Where:** `server/src/index.ts`, `server/src/recover.ts`.

## `--preserve-symlinks` breaks the server

- **Symptom:** Node refuses to load the db workspace's `.ts` files.
- **Cause:** the flag resolves the db workspace to its path inside `node_modules`, and Node
  will not strip types under there.
- **Avoid it by:** never adding `--preserve-symlinks`.
- **Where:** `server/package.json`, `package.json` (the scripts).

## PGlite times out when run beside the browser

- **Symptom:** a server test times out in a `beforeEach`, which looks like a slow database.
- **Cause:** the node project (PGlite) ran alongside the storybook project (Chromium).
- **Avoid it by:** keeping `node` and `dom` at `groupOrder: 0` and `storybook` at
  `groupOrder: 1` with `fileParallelism: false`, so the browser runs last and alone.
- **Where:** `vitest.config.ts`, `app/vitest.config.ts`.

## The story run dies on a machine with no fonts

- **Symptom:** every story file fails with "Browser connection was closed while running
  tests", on an idle machine.
- **Cause:** headless Chromium aborts when it needs a fallback font and there is no
  fontconfig file or no font. `DEBUG=pw:browser` shows
  `FATAL:…SkFontMgr_FontConfigInterface.cpp`.
- **Avoid it by:** installing fontconfig and a font, or pointing `FONTCONFIG_FILE` at a
  `fonts.conf` whose `<dir>` holds one.
- **Where:** `app/vitest.config.ts`.

## A Radix menu, select or dialog left open in a story

- **Symptom:** the stories after it fail to find elements by role, or fail accessibility.
- **Cause:** an open Radix overlay keeps `aria-hidden` on the rest of the page.
- **Avoid it by:** closing every menu, select and dialog at the end of a story; after
  picking from a select, waiting for its options to go before querying by role. A story
  that ends with a dialog open renders it through a wrapper that unmounts it on `onClose`,
  and presses Cancel (and Discard) at the end.
- **Where:** `app/src/**/*.stories.tsx`.

## A dialog still fading in on CI

- **Symptom:** a visibility check right after opening a dialog passes locally and fails on
  CI.
- **Cause:** CI's runner is slower, so the dialog is still animating in.
- **Avoid it by:** putting that check in `waitFor`.
- **Where:** `app/src/**/*.stories.tsx`.

## The presigner leaves upload headers unsigned

- **Symptom:** an agent's `curl` to a presigned PUT can send a different type or length
  than the upload declared.
- **Cause:** `@aws-sdk/s3-request-presigner` leaves `content-type` and `content-length`
  out of the signature unless told to sign them.
- **Avoid it by:** passing them in `signableHeaders`, as `server/src/storage/s3.ts` does
  (`PUT_SIGNED_HEADERS`).
- **Where:** `server/src/storage/s3.ts`.

## The SDK's default checksums

- **Symptom:** uploads or deletes fail on Backblaze B2 or older MinIO, while AWS and RustFS
  work.
- **Cause:** the AWS SDK sends flexible checksums by default, and `DeleteObjects` always
  needs one; those providers refuse them.
- **Avoid it by:** keeping `requestChecksumCalculation` and `responseChecksumValidation` at
  `WHEN_REQUIRED`, and deleting a single key with `DeleteObject`.
- **Where:** `server/src/storage/s3.ts`.

## Yoga's headers are not `Headers`

- **Symptom:** code that tells fetch-style headers from Express's record of them with
  `instanceof Headers` takes Yoga's for a record, and the caller's headers are lost.
- **Cause:** Yoga's request headers are not the global `Headers` class, so `instanceof
  Headers` is false.
- **Avoid it by:** building every URL from `server/src/http/forwarded.ts::forwardedHeaders`,
  and never checking `instanceof Headers`.
- **Where:** `server/src/http/forwarded.ts`, `server/src/sso/resolvers.ts`,
  `server/src/http/sso.ts`.

## A version's row can have no object

- **Symptom:** an operation that goes over every version of a document fails with
  `NoSuchKey`, or misses a version added while it ran.
- **Cause:** `update_document` adds a version's row before its bytes are in the bucket, and
  a server killed in between leaves the row behind. An update can also go live between
  listing the versions and acting on them.
- **Avoid it by:** allowing for a version that isn't live having nothing at its key, and
  checking under the document's row lock that no version was added since the list.
- **Where:** `server/src/documents/versions.ts::claimVersion`,
  `server/src/documents/rekey.ts`, `server/src/documents/delete.ts`,
  `server/src/documents/rollback.ts`.
