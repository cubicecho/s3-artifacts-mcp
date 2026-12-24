// The CDN list of Settings → General, typed one host to a line.

/** What separates the hosts in the field. */
const LINE_BREAK = '\n';
/**
 * A host name with an optional port, as typed. The server's `isCdnHost` (app-settings/cdn-hosts.ts) has the final
 * say, on the port's range and the length too.
 */
const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/i;

/**
 * Reads the hosts out of the field.
 *
 * @param text - The field's text.
 * @returns Each line's host, blank lines left out.
 */
export function parseCdnHosts(text: string): string[] {
  return text
    .split(LINE_BREAK)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * Writes a list as the field shows it.
 *
 * @param hosts - The hosts. The schema's list may hold a null, which names none.
 * @returns One host to a line.
 */
export function formatCdnHosts(hosts: readonly (string | null)[]): string {
  return hosts.filter((host) => host !== null).join(LINE_BREAK);
}

/**
 * What is wrong with a list as typed.
 *
 * @param text - The field's text.
 * @param maxHosts - The most hosts the server takes.
 * @returns The problem, or undefined when there is none.
 *
 * @remarks
 * The server checks it too.
 */
export function cdnHostsError(text: string, maxHosts: number): string | undefined {
  const hosts = parseCdnHosts(text);
  const wrong = hosts.find((host) => !HOST.test(host));
  if (wrong !== undefined) {
    return `"${wrong}" is not a host. Write one as cdn.example.com, with no https:// or path`;
  }
  const hasTooManyHosts = hosts.length > maxHosts;
  return hasTooManyHosts ? `List at most ${maxHosts} hosts` : undefined;
}
