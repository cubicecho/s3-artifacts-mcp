import './core/preflight.ts';

import { closeDatabase, db } from '@cubicecho/s3-artifacts-mcp-db';
import { createAuth } from './auth/better-auth.ts';
import { recoveryLink } from './auth/recovery.ts';
import { appUrl, configuredAppUrl } from './core/config.ts';

// `docker exec <container> node server/src/recover.ts`, beside the running server: prints a link that signs the owner
// in, once, for an owner with no session, no provider and no email left to sign in with.

const link = await recoveryLink(db, createAuth(db), appUrl());
if (link === null) {
  console.error('This instance has no owner yet. Open the app and set it up.');
} else {
  console.log(
    `Open this to sign in as the owner. It works once, until ${link.expiresAt.toISOString()}:\n\n${link.url}\n`,
  );
  if (configuredAppUrl() === null) {
    console.log('APP_URL is not set: replace the address before /auth/link with the one you open the app at.');
  }
}
await closeDatabase();
process.exit(link === null ? 1 : 0);
