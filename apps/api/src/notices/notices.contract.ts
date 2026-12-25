import { pageSchema, paginationQuerySchema } from '@library/kit';
import { z } from 'zod';
import { DESK_REASONS, NOTICE_KINDS } from '../db/schema.js';

export const idParamsSchema = z.object({ id: z.uuid() });

export const NOTICE_STATUSES = [
  'queued',
  'sent',
  'desk',
  'told',
  'not_needed',
  'failed',
  'uncertain',
  'dismissed',
] as const;

export const noticeSchema = z.object({
  id: z.uuid(),
  kind: z.enum(NOTICE_KINDS),
  step: z.number().int().min(1).describe('Which overdue reminder: 1 for the first, 2 for the next'),
  memberId: z.uuid(),
  memberName: z.string(),
  memberPhone: z.string().nullable(),
  bookTitle: z.string(),
  loanId: z.uuid().nullable(),
  dueOn: z.iso.date().nullable().describe("The due date, as a day in the library's time zone"),
  holdId: z.uuid().nullable(),
  releaseAt: z.iso.datetime().nullable(),
  status: z
    .enum(NOTICE_STATUSES)
    .describe('`desk`: not e-mailed, staff tell the member. `told`: they did'),
  deskReason: z.enum(DESK_REASONS).nullable(),
  subject: z.string().nullable(),
  body: z.string().nullable(),
  sentTo: z.string().nullable(),
  sentAt: z.iso.datetime().nullable(),
  toldAt: z.iso.datetime().nullable(),
  note: z.string().nullable().describe('Why it was not sent, when it was not'),
  createdAt: z.iso.datetime(),
});
export type NoticeDto = z.output<typeof noticeSchema>;
export const noticePageSchema = pageSchema(noticeSchema);

export const listNoticesQuerySchema = paginationQuerySchema.extend({
  memberId: z.uuid().optional(),
  loanId: z.uuid().optional(),
  status: z
    .enum(['to_tell', ...NOTICE_STATUSES])
    .optional()
    .describe(
      '`to_tell`: what the desk still has to tell members, leaving out what no longer matters',
    ),
});
export type ListNoticesQuery = z.output<typeof listNoticesQuerySchema>;

export const setPreferenceSchema = z
  .object({
    token: z.string().min(1).max(200).describe('From the link in the reminder'),
    remindBeforeDue: z.boolean(),
  })
  .strict();
export type SetPreference = z.output<typeof setPreferenceSchema>;
export const preferenceSchema = z.object({ remindBeforeDue: z.boolean() });
