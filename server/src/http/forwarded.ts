/** The headers better-auth reads the address a caller used from, when it has no APP_URL. */
const FORWARDED_PREFIX = 'x-forwarded-';

/** Fetch-style headers. Yoga's come from its own fetch implementation, so `instanceof Headers` can't tell them. */
interface HeaderList {
  forEach(callback: (value: string, name: string) => void): void;
}

/**
 * Tells fetch-style headers from Express's record of them.
 *
 * @param source - Either kind.
 * @returns Whether it has fetch's `forEach`.
 */
function isHeaderList(source: HeaderList | Record<string, string | string[] | undefined>): source is HeaderList {
  return typeof source.forEach === 'function';
}

/**
 * Builds the headers to hand better-auth for a call that builds a URL: the caller's own headers, with the
 * forwarded host and scheme rewritten to the origin Express resolved.
 *
 * @param origin - Where the caller reached this instance (`publicOrigin`): `APP_URL`, or the request's own
 *   scheme and host.
 * @param source - The caller's headers, from Express (`req.headers`) or fetch.
 * @returns New headers. Whether a hop may name the host is `trust proxy`'s decision, made once, so the
 *   client's own `x-forwarded-*` are dropped rather than passed on.
 */
export function forwardedHeaders(
  origin: string,
  source: HeaderList | Record<string, string | string[] | undefined>,
): Headers {
  const entries: [string, string | string[] | undefined][] = [];
  if (isHeaderList(source)) {
    source.forEach((value, name) => {
      entries.push([name, value]);
    });
  } else {
    entries.push(...Object.entries(source));
  }
  const headers = new Headers();
  for (const [name, value] of entries) {
    if (value === undefined || name.toLowerCase().startsWith(FORWARDED_PREFIX)) {
      continue;
    }
    for (const one of Array.isArray(value) ? value : [value]) {
      headers.append(name, one);
    }
  }
  const url = new URL(origin);
  headers.set('x-forwarded-host', url.host);
  headers.set('x-forwarded-proto', url.protocol.slice(0, -1));
  return headers;
}
