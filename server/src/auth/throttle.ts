import type { Context } from '../core/context.ts';

/** The auth mutations that are rate limited. Each has its own budget. */
export const AuthFlow = {
  SetUp: 'setUp',
  RequestSignIn: 'requestSignIn',
  SpendSignInLink: 'spendSignInLink',
  VerifyMagicLink: 'verifyMagicLink',
  VerifyOneTimeToken: 'verifyOneTimeToken',
} as const;
/** One of the flows in `AuthFlow`. */
export type AuthFlow = (typeof AuthFlow)[keyof typeof AuthFlow];

/**
 * Counts one attempt at an auth flow, by client address and by account.
 *
 * Two keys, because the two attacks differ: the address key stops one client
 * spraying many accounts, and the email key stops many clients burying one
 * address in sign-in links.
 *
 * @throws A TOO_MANY_REQUESTS error when the address or the account is over its budget.
 */
export function throttle(ctx: Context, flow: AuthFlow, email?: string): void {
  const keys = [`${flow}:ip:${ctx.ip}`];
  if (email !== undefined) {
    keys.push(`${flow}:email:${email.trim().toLowerCase()}`);
  }
  ctx.limiter.hit(...keys);
}
