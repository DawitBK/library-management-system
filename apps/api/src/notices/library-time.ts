/** Calendar days in the library's own time zone. A day is written YYYY-MM-DD. */

export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function parts(at: Date, timeZone: string, options: Intl.DateTimeFormatOptions) {
  const list = new Intl.DateTimeFormat('en-GB', { timeZone, ...options }).formatToParts(at);
  return (type: Intl.DateTimeFormatPartTypes) => list.find((p) => p.type === type)?.value ?? '';
}

/** The calendar day it is in the library at that moment. */
export function dayIn(timeZone: string, at: Date): string {
  const part = parts(at, timeZone, { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** The hour of the day it is in the library at that moment, 0 to 23. */
export function hourIn(timeZone: string, at: Date): number {
  return Number(parts(at, timeZone, { hour: '2-digit', hourCycle: 'h23' })('hour'));
}

/** Calendar days from one day to another; negative when `to` is earlier. Clock changes do not matter. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** For people: "Friday 25 December 2026 at 14:35". */
export function formatMoment(timeZone: string, at: Date): string {
  const part = parts(at, timeZone, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return `${part('weekday')} ${part('day')} ${part('month')} ${part('year')} at ${part('hour')}:${part('minute')}`;
}
