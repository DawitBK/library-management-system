import { formatMoment } from './library-time.js';

export interface Draft {
  subject: string;
  text: string;
}

export interface Sender {
  libraryName: string;
  timeZone: string;
}

export interface LoanFacts {
  memberName: string;
  bookTitle: string;
  dueAt: Date;
  /** Whether the desk can still renew this loan. */
  renewable: boolean;
  /** What the library charges per late day, in minor units; 0 when it charges nothing. */
  finePerDayMinor: number;
  /** Where the member turns the reminder before the due date off, or null when there is no such page. */
  preferencesUrl: string | null;
}

export interface HoldFacts {
  memberName: string;
  bookTitle: string;
  releaseAt: Date;
}

const money = (minor: number) => `ETB ${(minor / 100).toFixed(2)}`;
/** One line, whatever was typed into the catalogue. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

const letter = (sender: Sender, name: string, paragraphs: (string | false)[]) =>
  [`Hello ${oneLine(name)},`, ...paragraphs.filter((p) => p !== false), sender.libraryName].join(
    '\n\n',
  );

export function loanMessage(
  kind: 'due_soon' | 'due_today' | 'overdue',
  sender: Sender,
  facts: LoanFacts,
): Draft {
  const title = `"${oneLine(facts.bookTitle)}"`;
  const due = formatMoment(sender.timeZone, facts.dueAt);
  const fine = facts.finePerDayMinor > 0 && money(facts.finePerDayMinor);
  const renew =
    facts.renewable && 'If you need it longer, ask the desk to renew it before that time.';
  switch (kind) {
    case 'due_soon':
      return {
        subject: `Due soon: ${title}`,
        text: letter(sender, facts.memberName, [
          `${title} is due back on ${due}.`,
          renew,
          facts.preferencesUrl
            ? `You can turn off reminders like this one, sent before the due date: ${facts.preferencesUrl}`
            : 'If you do not want reminders before the due date, tell the desk.',
        ]),
      };
    case 'due_today':
      return {
        subject: `Due today: ${title}`,
        text: letter(sender, facts.memberName, [
          `${title} is due back today, ${due}.`,
          renew,
          fine && `After that time a fine of ${fine} is charged for each day it is late.`,
        ]),
      };
    case 'overdue':
      return {
        subject: `Overdue: ${title}`,
        text: letter(sender, facts.memberName, [
          `${title} was due back on ${due}, and our records show it is still with you. Please bring it back to the desk.`,
          fine &&
            `When it comes back, a fine of ${fine} is charged for each day it was late, counted from the due date.`,
          'If you have already returned it, please tell the desk.',
        ]),
      };
  }
}

export function holdMessage(sender: Sender, facts: HoldFacts): Draft {
  const title = `"${oneLine(facts.bookTitle)}"`;
  return {
    subject: `Ready to pick up: ${title}`,
    text: letter(sender, facts.memberName, [
      `${title}, which you reserved, is waiting for you at the desk.`,
      `We keep it for you until ${formatMoment(sender.timeZone, facts.releaseAt)}. After that it is released for others.`,
    ]),
  };
}
