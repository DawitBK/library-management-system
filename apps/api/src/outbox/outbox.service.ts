import { Inject, Injectable } from '@nestjs/common';
import { conflict, notFound, toPage } from '@library/kit';
import { count, desc, eq, inArray, sql } from 'drizzle-orm';
import { recordAudit } from '../common/audit.js';
import type { Principal } from '../common/auth.js';
import { DB, type Database } from '../db/db.module.js';
import {
  memberNotices,
  members,
  outboxEvents,
  type NoticeKind,
  type OutboxEventRow,
  type OutboxStatus,
} from '../db/schema.js';
import type { ListOutboxQuery, OutboxEventDto } from './outbox.contract.js';

/** The events that stopped and wait for a person. */
const ATTENTION: OutboxStatus[] = ['failed', 'uncertain'];

type Joined = {
  event: OutboxEventRow;
  kind: NoticeKind | null;
  memberId: string | null;
  memberName: string | null;
};

const toDto = ({ event, ...about }: Joined): OutboxEventDto => ({
  id: event.id,
  topic: event.topic,
  noticeId: event.noticeId,
  ...about,
  status: event.status,
  attempts: event.attempts,
  lastError: event.lastError,
  nextAttemptAt: event.nextAttemptAt.toISOString(),
  createdAt: event.createdAt.toISOString(),
  processedAt: event.processedAt?.toISOString() ?? null,
});

/** What an administrator can see and do about messages that did not reach a member. */
@Injectable()
export class OutboxService {
  constructor(@Inject(DB) private readonly db: Database) {}

  async list(query: ListOutboxQuery) {
    const where =
      query.status === 'attention'
        ? inArray(outboxEvents.status, ATTENTION)
        : query.status
          ? eq(outboxEvents.status, query.status)
          : undefined;
    const [rows, totals] = await Promise.all([
      this.joined(this.db)
        .where(where)
        .orderBy(desc(outboxEvents.id))
        .limit(query.limit)
        .offset(query.offset),
      this.db.select({ total: count() }).from(outboxEvents).where(where),
    ]);
    return toPage(rows.map(toDto), totals[0]?.total ?? 0, query);
  }

  /** Send a stopped event again. For an uncertain one this may be a second copy, which is why a person decides. */
  retry(principal: Principal, id: number): Promise<OutboxEventDto> {
    return this.settle(principal, id, 'outbox.retried', {
      status: 'pending',
      nextAttemptAt: sql`now()`,
      lockToken: null,
      handedOverAt: null,
    });
  }

  /** Close a stopped event without sending anything. */
  dismiss(principal: Principal, id: number): Promise<OutboxEventDto> {
    return this.settle(principal, id, 'outbox.dismissed', {
      status: 'dismissed',
      processedAt: sql`now()`,
      lockToken: null,
    });
  }

  private settle(
    principal: Principal,
    id: number,
    action: string,
    change: Parameters<ReturnType<Database['update']>['set']>[0],
  ): Promise<OutboxEventDto> {
    return this.db.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.id, id))
        .for('update');
      if (!before) throw notFound(`Event ${id} does not exist`);
      if (!ATTENTION.includes(before.status)) {
        throw conflict(
          'outbox-event-not-stopped',
          'This event is not waiting for you',
          `An event that is ${before.status} needs no decision`,
        );
      }
      await tx.update(outboxEvents).set(change).where(eq(outboxEvents.id, id));
      const [row] = await this.joined(tx).where(eq(outboxEvents.id, id));
      const after = toDto(row!);
      await recordAudit(tx, {
        actor: principal.userId,
        action,
        entityType: 'outbox-event',
        entityId: String(id),
        before: { status: before.status, lastError: before.lastError },
        after: { status: after.status },
      });
      return after;
    });
  }

  private joined(executor: Pick<Database, 'select'>) {
    return executor
      .select({
        event: outboxEvents,
        kind: memberNotices.kind,
        memberId: memberNotices.memberId,
        memberName: members.name,
      })
      .from(outboxEvents)
      .leftJoin(memberNotices, eq(memberNotices.id, outboxEvents.noticeId))
      .leftJoin(members, eq(members.id, memberNotices.memberId));
  }
}
