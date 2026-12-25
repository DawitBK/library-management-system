import type { ReminderSettings } from './reminder-rules.js';

export const NOTICE_OPTIONS = 'LIBRARY_NOTICE_OPTIONS';

export interface NoticeOptions {
  /** How often the outbox is looked at, in milliseconds; 0 turns the loop off. */
  outboxPollMs: number;
  /** How often reminders are planned, in milliseconds; 0 turns the loop off. */
  reminderPollMs: number;
  reminders: ReminderSettings;
  /** Signs the messages. */
  libraryName: string;
  /** The public address of the web app, or undefined for messages without links. */
  webUrl?: string | undefined;
  /** Signs the links in messages. */
  linkSecret: string;
}
