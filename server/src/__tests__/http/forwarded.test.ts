import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { forwardedHeaders } from '../../http/forwarded.ts';

// Anything that builds a URL hands better-auth `forwardedHeaders(ctx.origin, …)`, from Express's `req.headers` or
// from Yoga's request. Yoga's headers come from its own fetch implementation, not the global `Headers` class, so an
// `instanceof Headers` check quietly takes them for something else. Headers are told apart by shape instead.

const ORIGIN = 'https://docs.example.com';

/**
 * Fetch-style headers that are not the global `Headers` class, as Yoga's are.
 *
 * @param entries - Header names and values.
 * @returns An object with only `forEach`, like Yoga's headers.
 */
function yogaStyleHeaders(entries: Record<string, string>): {
  forEach(callback: (value: string, name: string) => void): void;
} {
  return {
    forEach(callback) {
      for (const [name, value] of Object.entries(entries)) {
        callback(value, name);
      }
    },
  };
}

describe('forwardedHeaders', () => {
  it("keeps the caller's own headers from Express's record", () => {
    const headers = forwardedHeaders(ORIGIN, { cookie: 'a=1', accept: ['text/html', 'application/json'] });

    expect(headers.get('cookie')).toBe('a=1');
    expect(headers.get('accept')).toBe('text/html, application/json');
  });

  it("keeps the caller's own headers from fetch-style headers that are not the global class", () => {
    const headers = forwardedHeaders(ORIGIN, yogaStyleHeaders({ cookie: 'a=1' }));

    expect(headers.get('cookie')).toBe('a=1');
  });

  it("replaces the client's forwarded host and scheme with the origin's", () => {
    const source = { 'x-forwarded-host': 'evil.example.net', 'X-Forwarded-Proto': 'http' };

    const headers = forwardedHeaders(ORIGIN, source);

    expect(headers.get('x-forwarded-host')).toBe('docs.example.com');
    expect(headers.get('x-forwarded-proto')).toBe('https');
  });

  it("drops the client's other forwarded headers", () => {
    const headers = forwardedHeaders(ORIGIN, { 'x-forwarded-for': '10.0.0.1' });

    expect(headers.has('x-forwarded-for')).toBe(false);
  });
});

const SRC = new URL('../../', import.meta.url);

/** The one file that may name it, in the comment that says why not, and this test. */
const ALLOWED = ['http/forwarded.ts', '__tests__/http/forwarded.test.ts'];

describe('the server source', () => {
  it('never tells headers apart with instanceof Headers', () => {
    const files = globSync('**/*.ts', { cwd: SRC, exclude: ALLOWED });

    const offenders = files.filter((file) => /instanceof\s+Headers\b/.test(readFileSync(new URL(file, SRC), 'utf8')));

    expect(offenders).toEqual([]);
  });
});
