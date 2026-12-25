import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { applyKit } from '@library/kit';
import type { Logger } from 'pino';
import { AppModule } from './app.module.js';
import { systemClock, type Clock } from './common/clock.js';
import type { Env } from './config.js';
import { NoMailer, SmtpMailer, type Mailer } from './outbox/mailer.js';

export interface AppOptions {
  logger?: Logger;
  /** Replace the mailer that the environment asks for (tests capture messages instead of sending them). */
  mailer?: Mailer;
  /** Replace the clock that reminders go by (tests move the day). */
  clock?: Clock;
}

const mailerFrom = (env: Env): Mailer =>
  env.SMTP_URL && env.MAIL_FROM ? new SmtpMailer(env.SMTP_URL, env.MAIL_FROM) : new NoMailer();

/** Build the application. Shared by `main.ts` and the integration tests. */
export async function createApp(env: Env, options: AppOptions = {}): Promise<INestApplication> {
  const app = await NestFactory.create(
    AppModule.register(
      env.DATABASE_URL,
      {
        jwtSecret: env.JWT_SECRET,
        accessTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
        refreshTtlSeconds: env.REFRESH_TOKEN_TTL_SECONDS,
        oidc:
          env.OIDC_ISSUER && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET
            ? {
                issuer: env.OIDC_ISSUER,
                clientId: env.OIDC_CLIENT_ID,
                clientSecret: env.OIDC_CLIENT_SECRET,
                internalUrl: env.OIDC_INTERNAL_URL,
              }
            : undefined,
      },
      {
        options: {
          outboxPollMs: env.OUTBOX_POLL_MS,
          reminderPollMs: env.REMINDER_POLL_MS,
          reminders: {
            timeZone: env.LIBRARY_TIME_ZONE,
            daysBefore: env.REMINDER_DAYS_BEFORE,
            overdueDays: env.REMINDER_OVERDUE_DAYS,
            fromHour: env.REMINDER_FROM_HOUR,
          },
          libraryName: env.LIBRARY_NAME,
          webUrl: env.WEB_URL,
          linkSecret: env.JWT_SECRET,
        },
        mailer: options.mailer ?? mailerFrom(env),
        clock: options.clock ?? systemClock,
      },
    ),
    { logger: env.NODE_ENV === 'test' ? false : ['error', 'warn'] },
  );
  applyKit(app, options.logger);
  await app.init();
  return app;
}
