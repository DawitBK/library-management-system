import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * Members have no account, so the link in a reminder carries its own proof: the member's id, signed
 * with a key derived from the server's secret. It opens one thing only, the choice about reminders
 * before the due date, and shows nothing about the member. Changing JWT_SECRET ends all older links.
 */
const sign = (secret: string, memberId: string) =>
  createHmac('sha256', secret)
    .update(`library:reminder-preference:${memberId}`)
    .digest('base64url');

export const preferenceToken = (secret: string, memberId: string): string =>
  `${memberId}.${sign(secret, memberId)}`;

/** The member a token was made for, or null when it was not made here. */
export function readPreferenceToken(secret: string, token: string): string | null {
  const dot = token.indexOf('.');
  const memberId = token.slice(0, Math.max(dot, 0));
  if (!z.uuid().safeParse(memberId).success) return null;
  const expected = Buffer.from(sign(secret, memberId));
  const given = Buffer.from(token.slice(dot + 1));
  return given.length === expected.length && timingSafeEqual(given, expected) ? memberId : null;
}
