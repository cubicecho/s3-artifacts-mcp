import { throttle as countAttempt } from '@cubicecho/server-kit/rate-limit';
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
 * address in sign-in links. The kit's limiter holds the counts; this adds the
 * flow's name and the address's normalization, so `Alice@Example.com` and
 * `alice@example.com` share one budget.
 *
 * @throws A TOO_MANY_REQUESTS error when the address or the account is over its budget.
 */
export function throttle(ctx: Context, flow: AuthFlow, email?: string): void {
  countAttempt(ctx, flow, email === undefined ? undefined : email.trim().toLowerCase());
}
