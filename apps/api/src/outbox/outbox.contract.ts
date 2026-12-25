import { pageSchema, paginationQuerySchema } from '@library/kit';
import { z } from 'zod';
import { NOTICE_KINDS, OUTBOX_STATUSES } from '../db/schema.js';

export const outboxEventSchema = z.object({
  id: z.number().int(),
  topic: z.string(),
  noticeId: z.uuid().nullable(),
  kind: z.enum(NOTICE_KINDS).nullable(),
  memberId: z.uuid().nullable(),
  memberName: z.string().nullable(),
  status: z.enum(OUTBOX_STATUSES),
  attempts: z.number().int(),
  lastError: z.string().nullable(),
  nextAttemptAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  processedAt: z.iso.datetime().nullable(),
});
export type OutboxEventDto = z.output<typeof outboxEventSchema>;
export const outboxEventPageSchema = pageSchema(outboxEventSchema);

export const listOutboxQuerySchema = paginationQuerySchema.extend({
  status: z
    .enum(['attention', ...OUTBOX_STATUSES])
    .optional()
    .describe('`attention` means failed or uncertain: the events waiting for an administrator'),
});
export type ListOutboxQuery = z.output<typeof listOutboxQuerySchema>;

export const outboxParamsSchema = z.object({
  id: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
