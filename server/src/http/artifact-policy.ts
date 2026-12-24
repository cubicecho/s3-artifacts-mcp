// What an artifact page may do. It runs the scripts an agent wrote, in an anonymous origin of its own: it holds no
// cookies or storage, and can read neither the app nor another page.

/** Leaves out `allow-same-origin`, which would give every page the content host's own origin. */
const SANDBOX = 'sandbox allow-scripts allow-forms allow-popups';
/** The host the page came from. */
const SELF = "'self'";
/** Scripts and styles written in the page itself. */
const INLINE = "'unsafe-inline'";

/**
 * Builds the `Content-Security-Policy` of an answer under `/a`.
 *
 * @param cdnHosts - The CDNs the page may load from and connect to, each accepted by `isCdnHost`.
 * @returns The header's value.
 */
export function artifactPolicy(cdnHosts: readonly string[]): string {
  const hosts = [SELF, ...cdnHosts].join(' ');
  return `${SANDBOX}; script-src ${hosts} ${INLINE}; style-src ${hosts} ${INLINE}; connect-src ${hosts}`;
}
