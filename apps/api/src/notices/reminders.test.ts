import { describe, expect, it } from 'vitest';
import { dayIn, daysBetween, formatMoment, hourIn, isTimeZone } from './library-time.js';
import { holdMessage, loanMessage, type LoanFacts } from './messages.js';
import { preferenceToken, readPreferenceToken } from './preference-link.js';
import { reminderFor, type ReminderSettings } from './reminder-rules.js';

const ADDIS = 'Africa/Addis_Ababa';

describe("the library's calendar", () => {
  it('changes day at midnight in the library, not at midnight UTC', () => {
    expect(dayIn(ADDIS, new Date('2026-12-25T20:59:59Z'))).toBe('2026-12-25');
    expect(dayIn(ADDIS, new Date('2026-12-25T21:00:00Z'))).toBe('2026-12-26');
    expect(hourIn(ADDIS, new Date('2026-12-25T21:00:00Z'))).toBe(0);
    expect(hourIn(ADDIS, new Date('2026-12-25T20:59:59Z'))).toBe(23);
  });

  it('counts calendar days, also across a change to summer time', () => {
    const berlin = (iso: string) => dayIn('Europe/Berlin', new Date(iso));
    // 23 hours apart on the clock, one day apart on the calendar.
    expect(daysBetween(berlin('2026-03-28T12:00:00Z'), berlin('2026-03-29T11:00:00Z'))).toBe(1);
    expect(daysBetween('2026-12-31', '2027-01-03')).toBe(3);
    expect(daysBetween('2027-01-03', '2026-12-31')).toBe(-3);
  });

  it('writes a moment the way people do, and knows a time zone from a typing mistake', () => {
    expect(formatMoment(ADDIS, new Date('2026-12-25T21:05:00Z'))).toBe(
      'Saturday 26 December 2026 at 00:05',
    );
    expect(isTimeZone(ADDIS)).toBe(true);
    expect(isTimeZone('Africa/Adis')).toBe(false);
  });
});

describe('which reminder a loan needs', () => {
  const settings: ReminderSettings = {
    timeZone: ADDIS,
    daysBefore: 2,
    overdueDays: [3, 10],
    fromHour: 8,
  };
  const plan = (days: number[], s = settings) =>
    days.map((d) => {
      const r = reminderFor(d, s);
      return r ? `${r.kind}${r.kind === 'overdue' ? r.step : ''}` : '-';
    });

  it('sends one before, one on the day and one for each overdue step', () => {
    expect(plan([-3, -2, -1, 0, 1, 2, 3])).toEqual([
      '-',
      'due_soon',
      'due_soon',
      'due_today',
      '-',
      '-',
      'overdue1',
    ]);
  });

  it('catches up for two days and then stays quiet, so old loans get nothing on the first start', () => {
    expect(plan([5, 6, 9, 10, 12, 13, 400])).toEqual([
      'overdue1',
      '-',
      '-',
      'overdue2',
      'overdue2',
      '-',
      '-',
    ]);
  });

  it('follows the settings', () => {
    expect(plan([-1, 0, 3], { ...settings, daysBefore: 0, overdueDays: [] })).toEqual([
      '-',
      'due_today',
      '-',
    ]);
    // Steps closer together than the catch-up window: the later one takes over.
    expect(plan([1, 2, 3], { ...settings, overdueDays: [1, 2] })).toEqual([
      'overdue1',
      'overdue2',
      'overdue2',
    ]);
  });
});

describe('the words', () => {
  const sender = { libraryName: 'City Library', timeZone: ADDIS };
  const facts: LoanFacts = {
    memberName: 'Alice Reader',
    bookTitle: 'Fikir Eske\nMekabir',
    dueAt: new Date('2026-12-25T11:35:00Z'),
    renewable: true,
    finePerDayMinor: 200,
    preferencesUrl: null,
  };

  it('names the book and the due time in the library, on one line in the subject', () => {
    const { subject, text } = loanMessage('due_soon', sender, facts);
    expect(subject).toBe('Due soon: "Fikir Eske Mekabir"');
    expect(text).toContain('due back on Friday 25 December 2026 at 14:35.');
    expect(text.startsWith('Hello Alice Reader,')).toBe(true);
    expect(text.endsWith('City Library')).toBe(true);
  });

  it('offers a renewal only when the desk can give one', () => {
    expect(loanMessage('due_today', sender, facts).text).toContain('renew');
    expect(loanMessage('due_today', sender, { ...facts, renewable: false }).text).not.toContain(
      'renew',
    );
  });

  it('mentions a fine only when the library charges one', () => {
    for (const kind of ['due_today', 'overdue'] as const) {
      expect(loanMessage(kind, sender, facts).text).toContain('a fine of ETB 2.00');
      expect(loanMessage(kind, sender, { ...facts, finePerDayMinor: 0 }).text).not.toMatch(/fine/i);
    }
  });

  it('says how to turn off the reminder before the due date, and only that one', () => {
    const url = 'https://library.example.com/reminders?token=t';
    expect(loanMessage('due_soon', sender, { ...facts, preferencesUrl: url }).text).toContain(url);
    expect(loanMessage('overdue', sender, { ...facts, preferencesUrl: url }).text).not.toContain(
      url,
    );
  });

  it('says until when a reserved book is kept', () => {
    const { subject, text } = holdMessage(sender, {
      memberName: 'Bob',
      bookTitle: 'Oromay',
      releaseAt: new Date('2026-12-28T07:00:00Z'),
    });
    expect(subject).toBe('Ready to pick up: "Oromay"');
    expect(text).toContain('until Monday 28 December 2026 at 10:00.');
  });
});

describe('the link in a reminder', () => {
  const id = '0193e4a0-0000-7000-8000-000000000001';
  it('is good for the member it was made for and nobody else', () => {
    const token = preferenceToken('secret-a', id);
    expect(readPreferenceToken('secret-a', token)).toBe(id);
    expect(readPreferenceToken('secret-b', token)).toBeNull();
    expect(readPreferenceToken('secret-a', token.replace(/1\./, '2.'))).toBeNull();
    for (const bad of ['', '.', id, `${id}.`, 'x.y', `${token}x`]) {
      expect(readPreferenceToken('secret-a', bad)).toBeNull();
    }
  });
});
