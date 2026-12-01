import type { MagicLink } from '@cubicecho/server-kit/auth';
import { smtpFrom, smtpUrl } from '../core/config.ts';
import { AUTH_DEFAULTS } from '../core/defaults.ts';

/**
 * Emails a sign-in link through `SMTP_URL`. The link is never logged.
 *
 * @param link - The address, and the link to send it.
 * @returns Resolves once the SMTP server has accepted the message.
 *
 * @remarks
 * nodemailer is an optional dependency, loaded by the first link: an instance with no `SMTP_URL` never loads it, and
 * preflight refuses one that has it and not the package.
 */
export async function sendMagicLinkEmail({ email, url }: MagicLink): Promise<void> {
  const { createTransport } = await import('nodemailer');
  const transport = createTransport(smtpUrl() ?? '');
  await transport.sendMail({
    from: smtpFrom(),
    to: email,
    subject: 'Your s3-artifacts-mcp sign-in link',
    text: `Sign in to s3-artifacts-mcp:\n\n${url}\n\nThe link works once, for ${AUTH_DEFAULTS.magicLinkTtlMinutes} minutes. If you did not ask for it, ignore this email.`,
  });
}
