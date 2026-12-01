import { ROUTES } from '@/lib/routes';

/** The fragment's key. The server's recovery command writes the same one (server-kit's `signInLinkUrl`). */
const TOKEN_KEY = 'token';

/**
 * The address a link for another device is opened at.
 *
 * @param origin - Where this browser reaches the app.
 * @param token - The link's token.
 * @returns The URL, with the token in its fragment, which no server is sent.
 */
export function signInLinkUrl(origin: string, token: string): string {
  return `${origin}${ROUTES.link}#${new URLSearchParams({ [TOKEN_KEY]: token })}`;
}

/**
 * Reads a link's token.
 *
 * @param hash - The URL's fragment, with its `#`.
 * @returns The token, or null when there is none.
 */
export function signInLinkToken(hash: string): string | null {
  return new URLSearchParams(hash.replace(/^#/, '')).get(TOKEN_KEY) || null;
}
