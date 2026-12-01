import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import { createSignInLink, signInLinkUrl } from '@cubicecho/server-kit/auth';
import type { Auth } from './better-auth.ts';
import { ownerId } from './owner.ts';

/** A link that signs the owner in. */
export interface RecoveryLink {
  url: string;
  expiresAt: Date;
}

/**
 * Makes a link that signs the owner in, once, for the recovery command (`recover.ts`). Whoever can run that can
 * read the database and the signing secret already, so the link gives them nothing they did not have.
 *
 * @param db - The database.
 * @param auth - The auth instance.
 * @param appUrl - Where the owner reaches the app.
 * @returns The link, or null on an instance nobody owns yet. No account is ever made.
 */
export async function recoveryLink(db: DB, auth: Auth, appUrl: string): Promise<RecoveryLink | null> {
  const owner = await ownerId(db);
  if (owner === null) {
    return null;
  }
  const { token, expiresAt } = await createSignInLink(auth, owner);
  return { url: signInLinkUrl(appUrl, token), expiresAt };
}
