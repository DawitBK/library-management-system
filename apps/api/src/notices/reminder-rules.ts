import type { NoticeKind } from '../db/schema.js';

export interface ReminderSettings {
  /** The library's time zone: it decides which day it is. */
  timeZone: string;
  /** Days before the due date for the first reminder; 0 sends none. */
  daysBefore: number;
  /** Days after the due date for each overdue reminder, smallest first. */
  overdueDays: number[];
  /** No reminder is planned before this hour of the library's day. */
  fromHour: number;
}

export interface Reminder {
  kind: Exclude<NoticeKind, 'hold_ready'>;
  step: number;
}

/**
 * An overdue reminder that could not be sent on its day (the service was down, or was only just turned
 * on) is still sent on the next two days, and after that no more. So the first start does not write to
 * everyone who has been late for months; the desk sees those on the overdue report.
 */
export const OVERDUE_WINDOW_DAYS = 3;

/** The reminder a loan needs today, if any. `daysLate` counts calendar days and is negative before the due date. */
export function reminderFor(daysLate: number, settings: ReminderSettings): Reminder | null {
  if (daysLate < 0) {
    return -daysLate <= settings.daysBefore ? { kind: 'due_soon', step: 1 } : null;
  }
  if (daysLate === 0) return { kind: 'due_today', step: 1 };
  const index = settings.overdueDays.findLastIndex((day) => day <= daysLate);
  if (index < 0 || daysLate >= settings.overdueDays[index]! + OVERDUE_WINDOW_DAYS) return null;
  return { kind: 'overdue', step: index + 1 };
}
