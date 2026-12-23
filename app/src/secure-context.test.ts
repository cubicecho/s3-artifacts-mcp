import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// A self-hosted instance is reached over plain HTTP at a LAN address, which is not a secure context, so the browser
// leaves `crypto.randomUUID`, `crypto.subtle` and `navigator.clipboard` undefined there. Dev never shows it, because
// Vite serves on `localhost`, which is. So the app reaches these only through code that copes with their absence:
// `clientId()` in `lib/id.ts` for an id, and cubeui's `CopyButton` (vendored, which checks first) for the clipboard.

const SRC = new URL('.', import.meta.url);

/** A member that exists only in a secure context, with or without optional chaining before it. */
const SECURE_CONTEXT_ONLY = /\b(?:crypto\??\.(?:randomUUID|subtle)|navigator\??\.clipboard)\b/;

/** Files allowed to name them: the fallback and its test, the vendored registry, and this scan. */
const ALLOWED = ['lib/id.ts', 'lib/id.test.ts', 'components/ui/**', 'secure-context.test.ts'];

describe('the app source', () => {
  it('never reaches a secure-context-only API directly', () => {
    const files = globSync('**/*.{ts,tsx}', { cwd: SRC, exclude: ALLOWED });

    const offenders = files.filter((file) => SECURE_CONTEXT_ONLY.test(readFileSync(new URL(file, SRC), 'utf8')));

    expect(offenders).toEqual([]);
  });
});
