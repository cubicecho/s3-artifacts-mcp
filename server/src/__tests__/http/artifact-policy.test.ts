import { APP_SETTINGS_DEFAULTS } from '@cubicecho/s3-artifacts-mcp-db/defaults';
import { describe, expect, it } from 'vitest';
import { artifactPolicy } from '../../http/artifact-policy.ts';

/** Reads a policy's directives by name. */
function directivesOf(policy: string): Record<string, string[]> {
  const directives = policy.split('; ').map((directive) => directive.split(' '));
  return Object.fromEntries(directives.map(([name, ...values]) => [name, values]));
}

describe('artifactPolicy', () => {
  it('sandboxes a page into an origin of its own', () => {
    expect(directivesOf(artifactPolicy([])).sandbox).toEqual(['allow-scripts', 'allow-forms', 'allow-popups']);
  });

  it('allows scripts, styles and connections to the page host and the shipped CDNs, and no other host', () => {
    const hosts = ["'self'", 'cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'unpkg.com'];

    expect(directivesOf(artifactPolicy(APP_SETTINGS_DEFAULTS.artifactCdnHosts))).toMatchObject({
      'script-src': [...hosts, "'unsafe-inline'"],
      'style-src': [...hosts, "'unsafe-inline'"],
      'connect-src': hosts,
    });
  });

  it('allows the page host alone when no CDN is listed', () => {
    expect(directivesOf(artifactPolicy([]))).toMatchObject({
      'script-src': ["'self'", "'unsafe-inline'"],
      'style-src': ["'self'", "'unsafe-inline'"],
      'connect-src': ["'self'"],
    });
  });
});
