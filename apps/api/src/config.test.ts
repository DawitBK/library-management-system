import { describe, expect, it } from 'vitest';
import { envSchema } from './config.js';

const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db', JWT_SECRET: 'x'.repeat(32) };
const parse = (extra: Record<string, string | undefined>) =>
  envSchema.safeParse({ ...base, ...extra });

describe('OIDC_INTERNAL_URL', () => {
  it("is optional: absent keeps today's behaviour", () => {
    const result = parse({});
    expect(result.success).toBe(true);
    expect(result.data?.OIDC_INTERNAL_URL).toBeUndefined();
  });

  it.each([
    'http://sso:7300',
    'https://idp.internal',
    'http://127.0.0.1:7300',
    'http://gateway:8080/idp',
  ])('accepts the absolute http or https address %s', (value) => {
    const result = parse({ OIDC_INTERNAL_URL: value });
    expect(result.success).toBe(true);
    expect(result.data?.OIDC_INTERNAL_URL).toBe(value);
  });

  it.each([
    ['a trailing slash', 'http://sso:7300/'],
    ['another scheme', 'ftp://sso:7300'],
    ['a file address', 'file:///sso'],
    ['a scheme-less host', 'sso:7300'],
    ['a relative path', '/sso'],
    ['an empty value', ''],
  ])('rejects %s', (_label, value) => {
    expect(parse({ OIDC_INTERNAL_URL: value }).success).toBe(false);
  });
});

describe('messages to members', () => {
  it('has working defaults and sends no e-mail until a mail server is set', () => {
    expect(parse({}).data).toMatchObject({
      LIBRARY_TIME_ZONE: 'Africa/Addis_Ababa',
      REMINDER_DAYS_BEFORE: 2,
      REMINDER_OVERDUE_DAYS: [3, 10],
      REMINDER_FROM_HOUR: 8,
    });
    expect(parse({}).data?.SMTP_URL).toBeUndefined();
  });

  it('reads the overdue days in any order, and an empty value as none', () => {
    const days = (value: string) =>
      parse({ REMINDER_OVERDUE_DAYS: value }).data?.REMINDER_OVERDUE_DAYS;
    expect(days('10, 3,3')).toEqual([3, 10]);
    expect(days('')).toEqual([]);
  });

  it.each([
    ['an unknown time zone', { LIBRARY_TIME_ZONE: 'Addis' }],
    ['days that are not days', { REMINDER_OVERDUE_DAYS: '3,x' }],
    ['day 0 as overdue', { REMINDER_OVERDUE_DAYS: '0' }],
    ['a mail server without a sender', { SMTP_URL: 'smtp://mail.test', WEB_URL: 'https://l.test' }],
    [
      'a mail server without the web address',
      { SMTP_URL: 'smtp://mail.test', MAIL_FROM: 'a@l.test' },
    ],
  ])('refuses %s', (_label, value) => {
    expect(parse(value).success).toBe(false);
  });

  it('accepts a complete mail setup', () => {
    const result = parse({
      SMTP_URL: 'smtps://u:p@mail.test:465',
      MAIL_FROM: 'Library <a@l.test>',
      WEB_URL: 'https://l.test/',
    });
    expect(result.data?.WEB_URL).toBe('https://l.test');
  });
});
