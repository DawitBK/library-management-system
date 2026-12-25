import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { and, asc, between, eq, gt, isNull } from 'drizzle-orm';
import { CLOCK, type Clock } from '../common/clock.js';
import { DB, type Database } from '../db/db.module.js';
import { loans, members } from '../db/schema.js';
import { expireStaleHolds } from '../holds/hold-queue.js';
import { dayIn, daysBetween, hourIn } from './library-time.js';
import { NOTICE_OPTIONS, type NoticeOptions } from './options.js';
import { queueNotices } from './queue.js';
import { OVERDUE_WINDOW_DAYS, reminderFor } from './reminder-rules.js';

const PAGE = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Looks at the open loans and queues the reminder each one needs today. It keeps no state of its own
 * and may run as often as it likes, in several processes at once: the database allows one reminder of
 * each kind per loan and due date. It also releases reserved copies nobody picked up, so the next
 * member in line hears about theirs without waiting for the desk to do something.
 */
@Injectable()
export class ReminderPlanner implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Reminders');
  private timer: NodeJS.Timeout | undefined;
  private pass: Promise<void> | undefined;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(NOTICE_OPTIONS) private readonly options: NoticeOptions,
  ) {}

  onModuleInit(): void {
    if (this.options.reminderPollMs <= 0) return;
    this.timer = setInterval(() => {
      this.pass ??= this.run().finally(() => {
        this.pass = undefined;
      });
    }, this.options.reminderPollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.pass;
  }

  private async run(): Promise<void> {
    for (const [what, work] of [
      ['release holds', () => this.releaseHolds()],
      ['plan reminders', () => this.plan()],
    ] as const) {
      await work().catch((error: unknown) => {
        this.logger.error(`Could not ${what}: ${(error as Error).message}`);
      });
    }
  }

  async releaseHolds(): Promise<number> {
    return this.db.transaction((tx) => expireStaleHolds(tx, 'system', this.clock.now()));
  }

  /** Queue today's reminders. Returns how many were new. */
  async plan(): Promise<number> {
    const now = this.clock.now();
    const { reminders } = this.options;
    if (hourIn(reminders.timeZone, now) < reminders.fromHour) return 0;
    const today = dayIn(reminders.timeZone, now);
    // A little wider than any reminder needs, on either side; the exact day is worked out below.
    const reach = Math.max(0, ...reminders.overdueDays) + OVERDUE_WINDOW_DAYS + 1;
    const from = new Date(now.getTime() - reach * DAY_MS);
    const to = new Date(now.getTime() + (reminders.daysBefore + 1) * DAY_MS);

    let queued = 0;
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const page = await this.db
        .select({
          id: loans.id,
          memberId: loans.memberId,
          dueAt: loans.dueAt,
          remindBeforeDue: members.remindBeforeDue,
        })
        .from(loans)
        .innerJoin(members, eq(members.id, loans.memberId))
        .where(and(isNull(loans.returnedAt), between(loans.dueAt, from, to), gt(loans.id, after)))
        .orderBy(asc(loans.id))
        .limit(PAGE);
      const due = page.flatMap((loan) => {
        const dueOn = dayIn(reminders.timeZone, loan.dueAt);
        const reminder = reminderFor(daysBetween(dueOn, today), reminders);
        if (!reminder || (reminder.kind === 'due_soon' && !loan.remindBeforeDue)) return [];
        return [{ ...reminder, memberId: loan.memberId, loanId: loan.id, dueOn }];
      });
      queued += await this.db.transaction((tx) => queueNotices(tx, 'loan.reminder', due));
      if (page.length < PAGE) return queued;
      after = page.at(-1)!.id;
    }
  }
}
