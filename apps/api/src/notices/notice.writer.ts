import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt } from 'drizzle-orm';
import { POLICY } from '../circulation/policy.js';
import { CLOCK, type Clock } from '../common/clock.js';
import { DB, type Database } from '../db/db.module.js';
import {
  bookCopies,
  books,
  holds,
  loans,
  memberNotices,
  members,
  type DeskReason,
  type MemberRow,
  type NoticeRow,
} from '../db/schema.js';
import { dayIn } from './library-time.js';
import { holdMessage, loanMessage, type Draft } from './messages.js';
import { NOTICE_OPTIONS, type NoticeOptions } from './options.js';
import { preferenceToken } from './preference-link.js';

/** What to do with a notice now: send it, leave it to the desk, or nothing, with the reason. */
export type Written =
  { mail: Draft & { to: string } } | { desk: DeskReason; draft: Draft } | { skip: string };

/**
 * Writes a notice at the moment it goes out, from what is true at that moment. A reminder queued this
 * morning says nothing any more when the book came back, the loan was renewed or the hold was closed.
 */
@Injectable()
export class NoticeWriter {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(NOTICE_OPTIONS) private readonly options: NoticeOptions,
  ) {}

  async write(noticeId: string, mailConfigured: boolean): Promise<Written> {
    const [found] = await this.db
      .select({ notice: memberNotices, member: members })
      .from(memberNotices)
      .innerJoin(members, eq(members.id, memberNotices.memberId))
      .where(eq(memberNotices.id, noticeId));
    if (!found) throw new Error(`Notice ${noticeId} does not exist`);
    const { notice, member } = found;
    if (member.deletedAt) return { skip: 'The member left the library' };
    if (notice.toldAt) return { skip: 'The desk has already told the member' };

    const draft = notice.loanId
      ? await this.aboutLoan(notice, member)
      : await this.aboutHold(notice, member);
    if (typeof draft === 'string') return { skip: draft };
    if (member.status !== 'active') return { desk: 'suspended', draft };
    if (!member.email) return { desk: 'no_email', draft };
    if (!mailConfigured) return { desk: 'no_mail_server', draft };
    return { mail: { ...draft, to: member.email } };
  }

  /** The message, or the reason there is nothing to say. */
  private async aboutLoan(notice: NoticeRow, member: MemberRow): Promise<Draft | string> {
    const { timeZone } = this.options.reminders;
    const [loan] = await this.db
      .select({
        dueAt: loans.dueAt,
        returnedAt: loans.returnedAt,
        renewals: loans.renewals,
        bookTitle: books.title,
      })
      .from(loans)
      .innerJoin(bookCopies, eq(bookCopies.id, loans.copyId))
      .innerJoin(books, eq(books.id, bookCopies.bookId))
      .where(eq(loans.id, notice.loanId!));
    if (!loan) throw new Error(`Loan ${notice.loanId} does not exist`);
    if (loan.returnedAt) return 'The book is back';
    if (dayIn(timeZone, loan.dueAt) !== notice.dueOn) return 'The due date changed';

    const now = this.clock.now();
    const today = dayIn(timeZone, now);
    const kind = notice.kind as 'due_soon' | 'due_today' | 'overdue';
    if (kind === 'due_soon') {
      if (!member.remindBeforeDue) return 'The member turned this reminder off';
      if (today >= notice.dueOn) return 'Too late for a reminder before the due date';
    }
    if (kind === 'due_today' && today !== notice.dueOn) return 'The due date has passed';
    if (kind === 'overdue' && (await this.hasLaterReminder(notice))) {
      return 'A later reminder about this loan replaces it';
    }

    return loanMessage(kind, this.sender(), {
      memberName: member.name,
      bookTitle: loan.bookTitle,
      dueAt: loan.dueAt,
      renewable:
        member.status === 'active' && loan.renewals < POLICY.maxRenewals && loan.dueAt > now,
      finePerDayMinor: POLICY.finePerDayMinor,
      preferencesUrl: this.preferencesUrl(member.id),
    });
  }

  private async aboutHold(notice: NoticeRow, member: MemberRow): Promise<Draft | string> {
    const [hold] = await this.db
      .select({ status: holds.status, expiresAt: holds.expiresAt, bookTitle: books.title })
      .from(holds)
      .innerJoin(books, eq(books.id, holds.bookId))
      .where(eq(holds.id, notice.holdId!));
    if (!hold) throw new Error(`Hold ${notice.holdId} does not exist`);
    const releaseAt = notice.releaseAt!;
    if (hold.status !== 'ready' || hold.expiresAt?.getTime() !== releaseAt.getTime()) {
      return 'The book is no longer set aside for this member';
    }
    if (releaseAt <= this.clock.now()) return 'The time to pick it up has passed';
    return holdMessage(this.sender(), {
      memberName: member.name,
      bookTitle: hold.bookTitle,
      releaseAt,
    });
  }

  private async hasLaterReminder(notice: NoticeRow): Promise<boolean> {
    const later = await this.db
      .select({ id: memberNotices.id })
      .from(memberNotices)
      .where(
        and(
          eq(memberNotices.loanId, notice.loanId!),
          eq(memberNotices.dueOn, notice.dueOn!),
          eq(memberNotices.kind, 'overdue'),
          gt(memberNotices.step, notice.step),
        ),
      )
      .limit(1);
    return later.length > 0;
  }

  private sender() {
    return {
      libraryName: this.options.libraryName,
      timeZone: this.options.reminders.timeZone,
    };
  }

  private preferencesUrl(memberId: string): string | null {
    if (!this.options.webUrl) return null;
    const token = preferenceToken(this.options.linkSecret, memberId);
    return `${this.options.webUrl}/reminders?token=${token}`;
  }
}
