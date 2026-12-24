// The CDN hosts the owner lists for artifact pages. Each one is written into the pages' `Content-Security-Policy`
// (http/artifact-policy.ts), where a space, a semicolon or a quote would add a source or a directive.

/**
 * A host name or IPv4 address in lower case, with an optional port. The settings form has its own copy, `HOST` in
 * app/src/lib/cdn-hosts.ts, which must take every host this one does.
 */
const CDN_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::(?<port>\d{1,5}))?$/;
/** The longest a host name may be in DNS, with room for `:` and a port, in characters. */
const HOST_MAX_LENGTH = 259;
/** The largest TCP port. */
const MAX_PORT = 65_535;

/**
 * Says whether a value may be written into an artifact page's policy as a CDN.
 *
 * @param value - The host, already trimmed and in lower case.
 * @returns true for a bare host with an optional port; false for a scheme, a path, a wildcard or a CSP keyword.
 */
export function isCdnHost(value: string): boolean {
  const isTooLong = value.length > HOST_MAX_LENGTH;
  if (isTooLong) {
    return false;
  }
  const match = CDN_HOST.exec(value);
  if (match === null) {
    return false;
  }
  const port = match.groups?.port;
  return port === undefined || (Number(port) > 0 && Number(port) <= MAX_PORT);
}
