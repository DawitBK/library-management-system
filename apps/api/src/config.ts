import { baseEnvSchema } from '@library/kit';
import { z } from 'zod';
import { isTimeZone } from './notices/library-time.js';

/** "3,10": whole days, each once, smallest first. An empty value means none. */
const dayList = z
  .string()
  .regex(/^\s*(\d{1,3}\s*(,\s*\d{1,3}\s*)*)?$/, 'must be whole numbers of days, such as 3,10')
  .transform((text) =>
    [
      ...new Set(
        text
          .split(',')
          .filter((part) => part.trim() !== '')
          .map(Number),
      ),
    ].sort((a, b) => a - b),
  )
  .refine((days) => days.every((day) => day >= 1 && day <= 365), 'must be between 1 and 365 days');

const settings = baseEnvSchema.extend({
  DATABASE_URL: z
    .string()
    .min(1)
    .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
  /** HMAC key for access tokens; at least 32 characters so a weak key fails at boot. */
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  /** Single sign-on: set all three, or none. */
  OIDC_ISSUER: z.url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  /**
   * Single sign-on, optional: where THIS server reaches the provider (for example http://sso:7300), so server-to-server
   * calls stay off the public internet. An absolute http or https URL without a trailing slash. Browsers keep using OIDC_ISSUER.
   */
  OIDC_INTERNAL_URL: z
    .url({ protocol: /^https?$/, error: 'must be an absolute http or https URL' })
    .refine((value) => !value.endsWith('/'), 'must not end with a slash')
    .optional(),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(3600)
    .default(60 * 60 * 24 * 14),
  /** The library's own time zone: it decides which day a book is due. */
  LIBRARY_TIME_ZONE: z
    .string()
    .refine(isTimeZone, 'must be a time zone name such as Africa/Addis_Ababa')
    .default('Africa/Addis_Ababa'),
  /** Signs the messages to members. */
  LIBRARY_NAME: z.string().trim().min(1).max(100).default('The library'),
  /** Days before the due date for the first reminder; 0 sends none. */
  REMINDER_DAYS_BEFORE: z.coerce.number().int().min(0).max(30).default(2),
  /** Days after the due date for each overdue reminder. */
  REMINDER_OVERDUE_DAYS: dayList.default([3, 10]),
  /** Reminders go out from this hour of the library's day on. */
  REMINDER_FROM_HOUR: z.coerce.number().int().min(0).max(23).default(8),
  /** How often loans are looked at for reminders, in milliseconds; 0: not in this process. */
  REMINDER_POLL_MS: z.coerce.number().int().min(0).default(60_000),
  /** How often waiting messages are sent, in milliseconds; 0: not in this process. */
  OUTBOX_POLL_MS: z.coerce.number().int().min(0).default(5_000),
  /** The mail server, smtp:// or smtps:// with its credentials. Without it the desk tells members. */
  SMTP_URL: z
    .string()
    .regex(/^smtps?:\/\//, 'must be an smtp:// or smtps:// URL')
    .optional(),
  /** The sender of every e-mail, for example `City Library <library@example.com>`. */
  MAIL_FROM: z.string().min(3).optional(),
  /** The public address of the web app: the link in reminders points there. */
  WEB_URL: z
    .url({ protocol: /^https?$/, error: 'must be an absolute http or https URL' })
    .transform((value) => value.replace(/\/+$/, ''))
    .optional(),
});

/** Settings that only make sense together fail at boot when one is missing. */
export const envSchema = settings.superRefine((env, ctx) => {
  if (!env.SMTP_URL) return;
  for (const name of ['MAIL_FROM', 'WEB_URL'] as const) {
    if (!env[name]) {
      ctx.addIssue({ code: 'custom', path: [name], message: 'is required with SMTP_URL' });
    }
  }
});

export type Env = z.output<typeof envSchema>;
