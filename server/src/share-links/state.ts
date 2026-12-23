// Whether a share link still opens. The bucket decides, not this database: a link works until its signature
// expires, or until the document is re-keyed and the version it was signed for leaves that key. A new live version
// revokes nothing. Revoked wins over expired, so a revoked link stays revoked rather than turning "expired" when its
// time is up.

/** Whether a share link still opens, as far as the server can tell. */
export const ShareLinkState = {
  /** A version of the document is at the key it was signed for, and it has not yet expired. */
  Active: 'active',
  /** Past its expiry: the bucket refuses the signature. */
  Expired: 'expired',
  /** The document was re-keyed or moved since, so the key it was signed for holds nothing. */
  Revoked: 'revoked',
} as const;
/** One of the states in `ShareLinkState`. */
export type ShareLinkState = (typeof ShareLinkState)[keyof typeof ShareLinkState];

/**
 * A link's state.
 *
 * @param link - Whether a version of its document is still at the key it was signed for, and when it expires.
 * @param now - The moment asked about.
 * @returns Revoked, expired or active.
 */
export function shareLinkState(link: { isAtVersionKey: boolean; expiresAt: Date }, now: Date): ShareLinkState {
  if (!link.isAtVersionKey) {
    return ShareLinkState.Revoked;
  }
  return link.expiresAt.getTime() <= now.getTime() ? ShareLinkState.Expired : ShareLinkState.Active;
}
