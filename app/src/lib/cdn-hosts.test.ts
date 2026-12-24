import { describe, expect, it } from 'vitest';
import { cdnHostsError, formatCdnHosts, parseCdnHosts } from './cdn-hosts';

const MAX_HOSTS = 2;

describe('the CDN list', () => {
  it('reads one host to a line, and no blank ones', () => {
    expect(parseCdnHosts(' cdn.example.com \r\n\n nas:8443\n')).toEqual(['cdn.example.com', 'nas:8443']);
    expect(parseCdnHosts(' \n')).toEqual([]);
  });

  it('writes a list back as it is read', () => {
    expect(formatCdnHosts(['cdn.example.com', 'nas:8443'])).toBe('cdn.example.com\nnas:8443');
  });

  it.each(['', 'cdn.example.com', 'CDN.example.com\nnas:8443'])('takes %j', (text) => {
    expect(cdnHostsError(text, MAX_HOSTS)).toBeUndefined();
  });

  it.each(['https://cdn.example.com', 'cdn.example.com/lib.js', '*.example.com', 'a.example.com b.example.com'])(
    'names %j as no host',
    (line) => {
      expect(cdnHostsError(`cdn.example.com\n${line}`, MAX_HOSTS)).toContain(`"${line}" is not a host`);
    },
  );

  it('refuses more hosts than the server takes', () => {
    expect(cdnHostsError('a.example.com\nb.example.com\nc.example.com', MAX_HOSTS)).toBe('List at most 2 hosts');
  });
});
