/** What time it is. Reminders take it from here, so a test can move the day without waiting for it. */
export interface Clock {
  now(): Date;
}

export const CLOCK = 'LIBRARY_CLOCK';

export const systemClock: Clock = { now: () => new Date() };
