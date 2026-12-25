import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { DB, type Database } from '../db/db.module.js';
import { memberNotices, outboxEvents, type OutboxEventRow } from '../db/schema.js';
import { NoticeWriter, type Written } from '../notices/notice.writer.js';
import { NOTICE_OPTIONS, type NoticeOptions } from '../notices/options.js';
import { MAILER, MailRefusedError, type Mailer } from './mailer.js';

const MAX_ATTEMPTS = 7;
/** Longer than any single e-mail can take (the mailer's own timeouts are far below it). */
const LEASE_SECONDS = 300;
/** 30 s, 2 min, 8 min, 32 min, 2 h, 6 h. */
const pauseSeconds = (attempts: number) => Math.min(30 * 4 ** (attempts - 1), 6 * 3600);

/**
 * Sends the outbox to members. One notice is one e-mail, also with several API processes and when a
 * process dies halfway (ADR 0006):
 *
 * 1. claim one event with `FOR UPDATE SKIP LOCKED` and commit, under a fresh token and a time limit;
 * 2. write the e-mail from what is true now;
 * 3. commit "handed over", and only then give it to the mail server;
 * 4. commit the result.
 *
 * A process that dies before step 3 has sent nothing, so the event is simply tried again. One that
 * dies between 3 and 4 may have sent it: nobody can know, so the event becomes `uncertain` and an
 * administrator decides. A certain refusal is tried again with growing pauses, then kept as `failed`.
 */
@Injectable()
export class OutboxDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Outbox');
  private timer: NodeJS.Timeout | undefined;
  private pass: Promise<number> | undefined;
  private stopping = false;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(NOTICE_OPTIONS) private readonly options: NoticeOptions,
    @Inject(MAILER) private readonly mailer: Mailer,
    @Inject(NoticeWriter) private readonly writer: NoticeWriter,
  ) {}

  onModuleInit(): void {
    if (this.options.outboxPollMs <= 0) return;
    if (!this.mailer.configured) {
      this.logger.warn(
        'No mail server is configured (SMTP_URL): messages to members are listed at the desk',
      );
    }
    this.timer = setInterval(() => {
      this.pass ??= this.drain()
        .catch((error: unknown) => {
          this.logger.error(`The outbox could not be read: ${(error as Error).message}`);
          return 0;
        })
        .finally(() => {
          this.pass = undefined;
        });
    }, this.options.outboxPollMs);
    this.timer.unref();
  }

  /** Lets the e-mail in hand finish, so a normal restart never leaves an uncertain one behind. */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await this.pass;
  }

  /** Handle every event that is due, one at a time. Returns how many were handled. */
  async drain(): Promise<number> {
    await this.releaseExpired();
    let handled = 0;
    while (!this.stopping) {
      const event = await this.claim();
      if (!event) break;
      await this.handle(event);
      handled += 1;
    }
    return handled;
  }

  /** Events whose dispatcher disappeared: safe to try again only when nothing was handed over. */
  private async releaseExpired(): Promise<void> {
    const expired = and(
      eq(outboxEvents.status, 'sending'),
      lt(outboxEvents.lockedUntil, sql`now()`),
    );
    await this.db
      .update(outboxEvents)
      .set({
        status: sql`case when ${outboxEvents.attempts} >= ${MAX_ATTEMPTS} then 'failed' else 'pending' end`,
        nextAttemptAt: sql`now()`,
        lockedUntil: null,
        lastError: 'The dispatcher stopped before the e-mail was handed over',
      })
      .where(and(expired, isNull(outboxEvents.handedOverAt)));
    const uncertain = await this.db
      .update(outboxEvents)
      .set({
        status: 'uncertain',
        lockedUntil: null,
        lastError: 'The dispatcher stopped while sending: the e-mail may or may not have gone out',
      })
      .where(and(expired, isNotNull(outboxEvents.handedOverAt)))
      .returning({ id: outboxEvents.id });
    for (const { id } of uncertain) this.reportUncertain(id);
  }

  private async claim(): Promise<OutboxEventRow | undefined> {
    const due = this.db
      .select({ id: outboxEvents.id })
      .from(outboxEvents)
      .where(
        and(
          isNull(outboxEvents.processedAt),
          eq(outboxEvents.status, 'pending'),
          lte(outboxEvents.nextAttemptAt, sql`now()`),
        ),
      )
      .orderBy(asc(outboxEvents.id))
      .limit(1)
      .for('update', { skipLocked: true });
    const [event] = await this.db
      .update(outboxEvents)
      .set({
        status: 'sending',
        attempts: sql`${outboxEvents.attempts} + 1`,
        lockToken: randomUUID(),
        lockedUntil: sql`now() + make_interval(secs => ${LEASE_SECONDS})`,
        handedOverAt: null,
      })
      .where(eq(outboxEvents.id, sql`(${due})`))
      .returning();
    return event;
  }

  private async handle(event: OutboxEventRow): Promise<void> {
    if (!event.noticeId) return this.skip(event, 'A record only: nobody needs a message about it');
    let written: Written;
    try {
      written = await this.writer.write(event.noticeId, this.mailer.configured);
    } catch (error) {
      return this.refused(event, error as Error);
    }
    if ('skip' in written) return this.skip(event, written.skip);
    if ('desk' in written) return this.leaveToDesk(event, written);
    await this.send(event, written.mail);
  }

  private async send(
    event: OutboxEventRow,
    mail: Extract<Written, { mail: unknown }>['mail'],
  ): Promise<void> {
    const mine = await this.db.transaction(async (tx) => {
      const [held] = await tx
        .update(outboxEvents)
        .set({ handedOverAt: sql`now()` })
        .where(and(this.stillMine(event), sql`${outboxEvents.lockedUntil} > now()`))
        .returning({ id: outboxEvents.id });
      if (!held) return false;
      await tx
        .update(memberNotices)
        .set({ subject: mail.subject, body: mail.text, sentTo: mail.to })
        .where(eq(memberNotices.id, event.noticeId!));
      return true;
    });
    // Too slow: the claim ran out and the event belongs to someone else now.
    if (!mine) return;

    try {
      await this.mailer.send({
        ...mail,
        messageId: `<notice-${event.noticeId}@${this.mailDomain()}>`,
      });
    } catch (error) {
      if (error instanceof MailRefusedError) return this.refused(event, error);
      await this.db
        .update(outboxEvents)
        .set({
          status: 'uncertain',
          lockedUntil: null,
          lastError: `The e-mail may or may not have gone out: ${(error as Error).message}`.slice(
            0,
            500,
          ),
        })
        .where(this.stillMine(event));
      this.reportUncertain(event.id);
      return;
    }
    await this.db
      .update(outboxEvents)
      .set({ status: 'sent', processedAt: sql`now()`, lockedUntil: null, lastError: null })
      .where(
        // Also when the claim ran out meanwhile: the answer is known after all.
        and(
          eq(outboxEvents.id, event.id),
          eq(outboxEvents.lockToken, event.lockToken!),
          inArray(outboxEvents.status, ['sending', 'uncertain']),
        ),
      );
  }

  private async skip(
    event: OutboxEventRow,
    reason: string,
    db: Pick<Database, 'update'> = this.db,
  ): Promise<void> {
    await db
      .update(outboxEvents)
      .set({
        status: 'skipped',
        processedAt: sql`now()`,
        lockedUntil: null,
        lastError: reason,
      })
      .where(this.stillMine(event));
  }

  /** No e-mail: the notice goes on the desk's list, with the words to use. */
  private async leaveToDesk(
    event: OutboxEventRow,
    { desk, draft }: Extract<Written, { desk: unknown }>,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(memberNotices)
        .set({ deskReason: desk, subject: draft.subject, body: draft.text })
        .where(eq(memberNotices.id, event.noticeId!));
      await this.skip(event, 'Not e-mailed: the desk tells the member', tx);
    });
  }

  /** Nothing went out, for certain: try again after a pause, or give up and keep the reason. */
  private async refused(event: OutboxEventRow, error: Error): Promise<void> {
    // The database driver's own reason is on the cause; Drizzle puts the whole statement in its message.
    const cause =
      error instanceof MailRefusedError ? undefined : (error.cause as Error | undefined);
    const reason = (cause?.message ?? error.message).slice(0, 500);
    const last = event.attempts >= MAX_ATTEMPTS;
    this.logger.warn(
      `Event ${event.id} (${event.topic}) failed, try ${event.attempts}${last ? ', giving up' : ''}`,
    );
    await this.db
      .update(outboxEvents)
      .set({
        status: last ? 'failed' : 'pending',
        nextAttemptAt: sql`now() + make_interval(secs => ${pauseSeconds(event.attempts)})`,
        lockedUntil: null,
        handedOverAt: null,
        lastError: reason,
      })
      .where(this.stillMine(event));
  }

  private stillMine(event: OutboxEventRow) {
    return and(
      eq(outboxEvents.id, event.id),
      eq(outboxEvents.lockToken, event.lockToken!),
      eq(outboxEvents.status, 'sending'),
    );
  }

  private reportUncertain(id: number): void {
    this.logger.error(`Event ${id} is uncertain and waits for an administrator`);
  }

  private mailDomain(): string {
    return this.options.webUrl ? new URL(this.options.webUrl).hostname : 'library.invalid';
  }
}
