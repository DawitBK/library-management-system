import type { Tx } from '../db/db.module.js';
import { memberNotices, outboxEvents } from '../db/schema.js';

type NewNotice = typeof memberNotices.$inferInsert;

/**
 * Record notices and the events that will send them, together. A notice that exists already (the same
 * reminder for the same loan and due date, or the same pickup) is left alone, also when two processes
 * ask at once: the unique indexes decide, and only the one that inserted the notice queues an event.
 * Returns how many were new.
 */
export async function queueNotices(
  tx: Tx,
  topic: string,
  notices: NewNotice[],
  payload: Record<string, unknown> = {},
): Promise<number> {
  if (notices.length === 0) return 0;
  const created = await tx.insert(memberNotices).values(notices).onConflictDoNothing().returning({
    id: memberNotices.id,
    memberId: memberNotices.memberId,
    loanId: memberNotices.loanId,
    holdId: memberNotices.holdId,
  });
  if (created.length === 0) return 0;
  await tx.insert(outboxEvents).values(
    created.map(({ id, memberId, loanId, holdId }) => ({
      topic,
      noticeId: id,
      payload: { memberId, ...(loanId ? { loanId } : { holdId }), ...payload },
    })),
  );
  return created.length;
}
