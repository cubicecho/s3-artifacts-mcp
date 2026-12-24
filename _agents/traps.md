# Traps

Things in s3-artifacts-mcp that have already caught someone. This file lives at
`_agents/traps.md`. Read the entries for the area you are about to change. When the code
is fixed so a trap can no longer happen, remove its entry.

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

## An added field without `id` in the query

- **Symptom:** a hand-written field on a generated type (`Bucket.secretReadable`,
  `Document.contentUrl`) answers `BAD_USER_INPUT`.
- **Cause:** drizzle-graphql adds the primary key to the selection only when a query names
  no column, so the field's resolver gets a parent without `id`.
- **Avoid it by:** reading the id with `server/src/graphql/parent-id.ts::parentIdOf` in any
  new added field, and always selecting `id` in the app.
- **Where:** `server/src/graphql/parent-id.ts`.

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
