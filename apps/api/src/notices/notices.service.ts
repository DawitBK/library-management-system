import { Inject, Injectable } from '@nestjs/common';
import { conflict, notFound, toPage } from '@library/kit';
import { and, count, desc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { recordAudit } from '../common/audit.js';
import type { Principal } from '../common/auth.js';
import { CLOCK, type Clock } from '../common/clock.js';
import { DB, type Database } from '../db/db.module.js';
import {
  bookCopies,
  books,
  holds,
  loans,
  memberNotices,
  members,
  outboxEvents,
  type NoticeRow,
} from '../db/schema.js';
import { dayIn } from './library-time.js';
import type { ListNoticesQuery, NoticeDto, SetPreference } from './notices.contract.js';
import { NOTICE_OPTIONS, type NoticeOptions } from './options.js';
import { readPreferenceToken } from './preference-link.js';

const STATUS = sql<NoticeDto['status']>`case
  when ${memberNotices.toldAt} is not null then 'told'
  when ${memberNotices.deskReason} is not null then 'desk'
  when ${outboxEvents.status} in ('pending', 'sending') then 'queued'
  when ${outboxEvents.status} = 'skipped' then 'not_needed'
  else ${outboxEvents.status} end`;

const BOOK = sql`${books.id} = coalesce(${bookCopies.bookId}, ${holds.bookId})`;

const noticeColumns = {
  notice: memberNotices,
  status: STATUS,
  memberName: members.name,
  memberPhone: members.phone,
  bookTitle: books.title,
  processedAt: outboxEvents.processedAt,
  lastError: outboxEvents.lastError,
};

type Joined = {
  notice: NoticeRow;
  status: NoticeDto['status'];
  memberName: string;
  memberPhone: string | null;
  bookTitle: string;
  processedAt: Date | null;
  lastError: string | null;
};

const iso = (d: Date | null) => d?.toISOString() ?? null;

const toDto = ({ notice, processedAt, lastError, ...about }: Joined): NoticeDto => ({
  id: notice.id,
  kind: notice.kind,
  step: notice.step,
  memberId: notice.memberId,
  ...about,
  loanId: notice.loanId,
  dueOn: notice.dueOn,
  holdId: notice.holdId,
  releaseAt: iso(notice.releaseAt),
  deskReason: notice.deskReason,
  subject: notice.subject,
  body: notice.body,
  sentTo: notice.sentTo,
  sentAt: about.status === 'sent' ? iso(processedAt) : null,
  toldAt: iso(notice.toldAt),
  note: lastError,
  createdAt: notice.createdAt.toISOString(),
});

@Injectable()
export class NoticesService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(NOTICE_OPTIONS) private readonly options: NoticeOptions,
  ) {}

  async list(query: ListNoticesQuery) {
    const where: (SQL | undefined)[] = [];
    if (query.memberId) where.push(eq(memberNotices.memberId, query.memberId));
    if (query.loanId) where.push(eq(memberNotices.loanId, query.loanId));
    if (query.status === 'to_tell') where.push(this.stillToTell());
    else if (query.status) where.push(sql`${STATUS} = ${query.status}`);
    const [rows, totals] = await Promise.all([
      this.joined(this.db)
        .where(and(...where))
        .orderBy(desc(memberNotices.createdAt), desc(memberNotices.id))
        .limit(query.limit)
        .offset(query.offset),
      this.counted().where(and(...where)),
    ]);
    return toPage(rows.map(toDto), totals[0]?.total ?? 0, query);
  }

  /** Someone at the desk told the member, in person or by phone. */
  async markTold(actor: Principal, id: string): Promise<NoticeDto> {
    return this.db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: memberNotices.id })
        .from(memberNotices)
        .where(eq(memberNotices.id, id))
        .for('update');
      if (!locked) throw notFound(`Notice ${id} does not exist`);
      const [before] = await this.joined(tx).where(eq(memberNotices.id, id));
      if (before!.status !== 'desk' && before!.status !== 'failed') {
        throw conflict(
          'notice-not-for-the-desk',
          'There is nothing to tell the member',
          before!.status === 'told'
            ? 'Someone already told them'
            : 'This message went by e-mail or is no longer needed',
        );
      }
      await tx
        .update(memberNotices)
        .set({ toldAt: this.clock.now(), toldBy: actor.userId })
        .where(eq(memberNotices.id, id));
      await recordAudit(tx, {
        actor: actor.userId,
        action: 'notice.told',
        entityType: 'notice',
        entityId: id,
        after: { memberId: before!.notice.memberId, kind: before!.notice.kind },
      });
      const [after] = await this.joined(tx).where(eq(memberNotices.id, id));
      return toDto(after!);
    });
  }

  /** The choice a member makes with the link in a reminder. */
  async setPreference({ token, remindBeforeDue }: SetPreference) {
    const memberId = readPreferenceToken(this.options.linkSecret, token);
    const unknown = () => notFound('This link is not valid. Ask the library desk');
    if (!memberId) throw unknown();
    return this.db.transaction(async (tx) => {
      const [member] = await tx
        .select({ remindBeforeDue: members.remindBeforeDue })
        .from(members)
        .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
        .for('no key update');
      if (!member) throw unknown();
      if (member.remindBeforeDue !== remindBeforeDue) {
        await tx
          .update(members)
          .set({ remindBeforeDue, version: sql`${members.version} + 1`, updatedAt: sql`now()` })
          .where(eq(members.id, memberId));
        await recordAudit(tx, {
          actor: 'member',
          action: 'member.reminder-choice',
          entityType: 'member',
          entityId: memberId,
          before: { remindBeforeDue: member.remindBeforeDue },
          after: { remindBeforeDue },
        });
      }
      return { remindBeforeDue };
    });
  }

  /**
   * For the desk, or every try to e-mail it failed; nobody told the member yet; and it is still true.
   * A book that came back, a new due date or a later reminder takes the older one off the list.
   */
  private stillToTell(): SQL | undefined {
    const now = this.clock.now();
    const { timeZone } = this.options.reminders;
    const today = dayIn(timeZone, now);
    return and(
      isNull(memberNotices.toldAt),
      sql`(${memberNotices.deskReason} is not null or ${outboxEvents.status} = 'failed')`,
      isNull(members.deletedAt),
      sql`case when ${memberNotices.kind} = 'hold_ready'
        then ${holds.status} = 'ready' and ${holds.expiresAt} = ${memberNotices.releaseAt}
          and ${memberNotices.releaseAt} > ${now.toISOString()}::timestamptz
        else ${loans.returnedAt} is null
          and (${loans.dueAt} at time zone ${timeZone})::date = ${memberNotices.dueOn}
          and case ${memberNotices.kind}
            when 'due_soon' then ${memberNotices.dueOn} > ${today}::date
            when 'due_today' then ${memberNotices.dueOn} = ${today}::date
            else not exists (select 1 from member_notices later
              where later.loan_id = ${memberNotices.loanId} and later.due_on = ${memberNotices.dueOn}
                and later.kind = 'overdue' and later.step > ${memberNotices.step}) end
        end`,
    );
  }

  /** A notice is about a loan or about a hold; either way it has one book. */
  private joined(executor: Pick<Database, 'select'>) {
    return executor
      .select(noticeColumns)
      .from(memberNotices)
      .innerJoin(members, eq(members.id, memberNotices.memberId))
      .innerJoin(outboxEvents, eq(outboxEvents.noticeId, memberNotices.id))
      .leftJoin(loans, eq(loans.id, memberNotices.loanId))
      .leftJoin(bookCopies, eq(bookCopies.id, loans.copyId))
      .leftJoin(holds, eq(holds.id, memberNotices.holdId))
      .innerJoin(books, BOOK);
  }

  private counted() {
    return this.db
      .select({ total: count() })
      .from(memberNotices)
      .innerJoin(members, eq(members.id, memberNotices.memberId))
      .innerJoin(outboxEvents, eq(outboxEvents.noticeId, memberNotices.id))
      .leftJoin(loans, eq(loans.id, memberNotices.loanId))
      .leftJoin(holds, eq(holds.id, memberNotices.holdId));
  }
}
