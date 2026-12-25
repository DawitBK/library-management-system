import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Clock } from '../src/common/clock.js';
import { preferenceToken } from '../src/notices/preference-link.js';
import { ReminderPlanner } from '../src/notices/reminder.planner.js';
import { MailRefusedError, type Mailer, type MailMessage } from '../src/outbox/mailer.js';
import { OutboxDispatcher } from '../src/outbox/outbox.dispatcher.js';
import {
  makeBook,
  makeGenre,
  makeMember,
  makeStaff,
  startContext,
  type Session,
  type TestContext,
} from './helpers.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

class TestClock implements Clock {
  at: Date | null = null;
  now(): Date {
    return this.at ?? new Date();
  }
  set(iso: string | null): void {
    this.at = iso === null ? null : new Date(iso);
  }
}

/** Keeps what it is given; or refuses, or loses the connection halfway, as told. */
class TestMailer implements Mailer {
  configured = true;
  mode: 'accept' | 'refuse' | 'hang-up' = 'accept';
  sent: MailMessage[] = [];
  onSend: (() => Promise<void>) | null = null;

  async send(message: MailMessage): Promise<void> {
    await this.onSend?.();
    if (this.mode === 'refuse') throw new MailRefusedError('550 mailbox unavailable');
    if (this.mode === 'hang-up') throw new Error('Connection closed');
    this.sent.push(message);
  }
  to(email: string): string[] {
    return this.sent.filter((m) => m.to === email).map((m) => m.subject.split(':')[0]!);
  }
}

const clock = new TestClock();
const mailer = new TestMailer();
let ctx: TestContext;
let librarian: Session;
let admin: Session;
let genreId: string;

const plan = (c = ctx) => c.app.get(ReminderPlanner, { strict: false }).plan();
const releaseHolds = (c = ctx) => c.app.get(ReminderPlanner, { strict: false }).releaseHolds();
const drain = (c = ctx) => c.app.get(OutboxDispatcher, { strict: false }).drain();
/** What the background loops do, once, at that moment. */
async function runAt(iso: string) {
  clock.set(iso);
  await plan();
  await drain();
}

const send = (method: 'get' | 'post' | 'patch', path: string, body?: object, as = librarian) =>
  ctx.http()[method](`/api/v1${path}`).set(as.auth).send(body);
async function ok(request: ReturnType<typeof send>) {
  const res = await request;
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
}

interface Person {
  id: string;
  email: string;
  version: number;
}
const person = async (extra: object = {}): Promise<Person> =>
  ok(
    send('post', '/members', {
      name: 'Test Member',
      email: `${randomUUID()}@member.test`,
      ...extra,
    }),
  );

/** A book on loan to the member, due at that moment. */
async function loanDue(memberId: string, dueAt: string) {
  const book = await makeBook(ctx, librarian, genreId);
  const loan = await ok(send('post', '/loans', { memberId, bookId: book.id }));
  await ctx.pool.query(`update loans set borrowed_at = $2, due_at = $3 where id = $1`, [
    loan.id,
    new Date(Date.parse(dueAt) - 14 * DAY),
    dueAt,
  ]);
  return { ...loan, book } as { id: string; barcode: string; book: { id: string; title: string } };
}

const noticesOf = async (memberId: string) =>
  (await ok(send('get', `/notices?memberId=${memberId}&limit=100`))).items as {
    id: string;
    kind: string;
    step: number;
    status: string;
    deskReason: string | null;
    subject: string | null;
    body: string | null;
    sentTo: string | null;
    note: string | null;
    dueOn: string | null;
  }[];
const toTell = async (memberId: string) =>
  (await ok(send('get', `/notices?memberId=${memberId}&status=to_tell`))).items as {
    id: string;
    kind: string;
  }[];
const eventsOf = async (memberId: string) =>
  (
    await ctx.pool.query(
      `select e.* from outbox_events e join member_notices n on n.id = e.notice_id
        where n.member_id = $1 order by e.id`,
      [memberId],
    )
  ).rows;

beforeAll(async () => {
  ctx = await startContext({ mailer, clock });
  librarian = await makeStaff(ctx);
  admin = await makeStaff(ctx, 'admin');
  genreId = await makeGenre(ctx, librarian);
  // What an earlier run of this suite left behind, when the database is kept between runs.
  await ctx.pool.query(
    `update loans set returned_at = now() where returned_at is null and due_at >= '2030-01-01'`,
  );
  await drain();
});
beforeEach(() => {
  clock.set(null);
  mailer.mode = 'accept';
  mailer.configured = true;
  mailer.onSend = null;
  mailer.sent = [];
});
afterAll(async () => {
  await ctx.close();
});

// Every test that moves the clock has a year of its own, so no test finds another one's loans.

describe('reminders about a loan', () => {
  it('sends exactly the right messages, once each, from the loan to long after the due date', async () => {
    const member = await person();
    await loanDue(member.id, '2030-03-15T10:00:00Z'); // 13:00 in the library
    const days: Record<string, string> = {};
    for (
      let at = Date.parse('2030-03-01T00:30:00Z');
      at < Date.parse('2030-04-20');
      at += 6 * HOUR
    ) {
      const before = mailer.sent.length;
      await runAt(new Date(at).toISOString());
      for (const m of mailer.sent.slice(before)) {
        if (m.to === member.email) days[new Date(at).toISOString()] = m.subject.split(':')[0]!;
      }
    }
    expect(mailer.to(member.email)).toEqual(['Due soon', 'Due today', 'Overdue', 'Overdue']);
    // The first pass of each day that falls after 8:00 in the library (05:00 UTC).
    expect(days).toEqual({
      '2030-03-13T06:30:00.000Z': 'Due soon',
      '2030-03-15T06:30:00.000Z': 'Due today',
      '2030-03-18T06:30:00.000Z': 'Overdue',
      '2030-03-25T06:30:00.000Z': 'Overdue',
    });
    const notices = await noticesOf(member.id);
    expect(notices.map((n) => [n.kind, n.step, n.status])).toEqual([
      ['overdue', 2, 'sent'],
      ['overdue', 1, 'sent'],
      ['due_today', 1, 'sent'],
      ['due_soon', 1, 'sent'],
    ]);
    expect(notices.every((n) => n.sentTo === member.email && n.dueOn === '2030-03-15')).toBe(true);
    expect(notices[0]!.body).toContain('Friday 15 March 2030 at 13:00');
  });

  it("goes by the library's day: due just after midnight there is still the day before in UTC", async () => {
    const member = await person();
    await loanDue(member.id, '2031-05-10T21:30:00Z'); // 11 May, 00:30 in the library
    await runAt('2031-05-10T10:00:00Z');
    expect(mailer.to(member.email)).toEqual(['Due soon']);
    await runAt('2031-05-10T20:59:00Z'); // 23:59, still 10 May
    await runAt('2031-05-10T21:00:00Z'); // 11 May has begun, but nobody is written to at midnight
    await runAt('2031-05-11T04:59:00Z');
    expect(mailer.to(member.email)).toEqual(['Due soon']);
    await runAt('2031-05-11T05:00:00Z'); // 8:00
    expect(mailer.to(member.email)).toEqual(['Due soon', 'Due today']);
    expect(mailer.sent.at(-1)!.text).toContain('Sunday 11 May 2031 at 00:30');
    expect((await noticesOf(member.id))[0]!.dueOn).toBe('2031-05-11');
  });

  it('writes nothing about loans that were late long before reminders existed', async () => {
    const [recent, old] = [await person(), await person()];
    await loanDue(recent.id, '2032-06-01T10:00:00Z');
    await loanDue(old.id, '2032-05-01T10:00:00Z');
    await runAt('2032-06-05T10:00:00Z');
    expect(mailer.to(recent.email)).toEqual(['Overdue']);
    expect(mailer.to(old.email)).toEqual([]);
    expect(await noticesOf(old.id)).toEqual([]);
  });

  it('sends one reminder when two workers plan and send at the same time', async () => {
    const otherMailer = new TestMailer();
    const other = await startContext({ mailer: otherMailer, clock });
    try {
      const people = await Promise.all(Array.from({ length: 12 }, () => person()));
      for (const p of people) await loanDue(p.id, '2033-02-10T10:00:00Z');
      clock.set('2033-02-10T09:00:00Z');
      // Slow enough that both have work in hand at once.
      const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
      mailer.onSend = slow;
      otherMailer.onSend = slow;
      const planned = await Promise.all([plan(), plan(other), plan(), plan(other)]);
      expect(planned.reduce((a, b) => a + b)).toBe(12);
      await Promise.all([drain(), drain(other), drain(), drain(other)]);
      const all = [...mailer.sent, ...otherMailer.sent];
      expect(all.map((m) => m.to).sort()).toEqual(people.map((p) => p.email).sort());
      expect(mailer.sent.length).toBeGreaterThan(0);
      expect(otherMailer.sent.length).toBeGreaterThan(0);
      expect(new Set(all.map((m) => m.messageId)).size).toBe(12);
    } finally {
      await other.close();
    }
  });

  it('is limited by the database, not only by the code', async () => {
    const member = await person();
    const loan = await loanDue(member.id, '2034-01-10T10:00:00Z');
    const insert = (kind: string, step: number, dueOn = '2034-01-10') =>
      ctx.pool.query(
        `insert into member_notices (kind, step, member_id, loan_id, due_on) values ($1, $2, $3, $4, $5)`,
        [kind, step, member.id, loan.id, dueOn],
      );
    await insert('overdue', 1);
    await expect(insert('overdue', 1)).rejects.toMatchObject({ code: '23505' });
    await insert('overdue', 2);
    await insert('overdue', 1, '2034-01-24');
    await expect(insert('due_today', 2)).rejects.toMatchObject({ code: '23514' });
  });
});

describe('when something changes', () => {
  it('starts again for the new due date after a renewal, and drops what was waiting for the old one', async () => {
    const member = await person();
    const loan = await loanDue(member.id, '2035-04-10T10:00:00Z');
    await runAt('2035-04-08T09:00:00Z');
    clock.set('2035-04-10T06:00:00Z');
    await plan(); // "due today" is waiting...
    await ok(send('post', `/loans/${loan.id}/renew`)); // ...and the member renews: due 24 April
    await drain();
    expect(mailer.to(member.email)).toEqual(['Due soon']);
    await runAt('2035-04-13T09:00:00Z'); // would have been the first overdue reminder
    expect(mailer.to(member.email)).toEqual(['Due soon']);
    await runAt('2035-04-22T09:00:00Z');
    await runAt('2035-04-24T09:00:00Z');
    expect(mailer.to(member.email)).toEqual(['Due soon', 'Due soon', 'Due today']);
    const dropped = (await noticesOf(member.id)).find((n) => n.status === 'not_needed');
    expect(dropped).toMatchObject({ kind: 'due_today', note: 'The due date changed' });
  });

  it('follows a due date that was moved forward or back', async () => {
    const member = await person();
    const loan = await loanDue(member.id, '2036-04-10T10:00:00Z');
    await runAt('2036-04-08T09:00:00Z');
    await ctx.pool.query(`update loans set due_at = '2036-04-09T10:00:00Z' where id = $1`, [
      loan.id,
    ]);
    await runAt('2036-04-09T09:00:00Z');
    expect(mailer.to(member.email)).toEqual(['Due soon', 'Due today']);
  });

  it('says nothing about a book that came back, also when the reminder was already waiting', async () => {
    const member = await person();
    const loan = await loanDue(member.id, '2037-04-10T10:00:00Z');
    clock.set('2037-04-08T09:00:00Z');
    await plan();
    await ok(send('post', `/loans/${loan.id}/return`));
    await drain();
    await runAt('2037-04-10T09:00:00Z');
    await runAt('2037-04-13T09:00:00Z');
    expect(mailer.to(member.email)).toEqual([]);
    expect(await noticesOf(member.id)).toMatchObject([
      { kind: 'due_soon', status: 'not_needed', note: 'The book is back' },
    ]);
  });

  it('does not send a reminder that a mail outage made untrue', async () => {
    const member = await person();
    await loanDue(member.id, '2038-04-10T10:00:00Z');
    clock.set('2038-04-08T09:00:00Z');
    await plan();
    clock.set('2038-04-10T09:00:00Z');
    await plan();
    await drain();
    expect(mailer.to(member.email)).toEqual(['Due today']);
    // Both overdue reminders waiting at once: the member gets the later one only.
    clock.set('2038-04-13T09:00:00Z');
    await plan();
    clock.set('2038-04-20T09:00:00Z');
    await plan();
    await drain();
    expect(mailer.to(member.email)).toEqual(['Due today', 'Overdue']);
  });
});

describe('what the member chose, and who cannot be e-mailed', () => {
  it('lets a member turn off the reminder before the due date with the link in it; the others stay', async () => {
    const linked = await startContext({ mailer, clock }, { WEB_URL: 'https://library.test/' });
    const member = await person();
    try {
      await loanDue(member.id, '2039-04-10T10:00:00Z');
      clock.set('2039-04-08T09:00:00Z');
      await plan(linked);
      await drain(linked);
    } finally {
      await linked.close();
    }
    const url = /https:\/\/library\.test\/reminders\?token=(\S+)/.exec(mailer.sent.at(-1)!.text);
    const token = url?.[1];
    const choose = (body: object) => ctx.http().post('/api/v1/reminder-preferences').send(body);

    const off = await choose({ token, remindBeforeDue: false });
    expect(off.body).toEqual({ remindBeforeDue: false });
    expect(await ok(send('get', `/members/${member.id}`))).toMatchObject({
      remindBeforeDue: false,
    });
    const audit = await ctx.pool.query(
      `select actor from audit_log where entity_id = $1 and action = 'member.reminder-choice'`,
      [member.id],
    );
    expect(audit.rows).toEqual([{ actor: 'member' }]);

    mailer.sent = [];
    await loanDue(member.id, '2039-08-10T10:00:00Z');
    for (const day of ['08-08', '08-09', '08-10', '08-13']) await runAt(`2039-${day}T09:00:00Z`);
    expect(mailer.to(member.email)).toEqual(['Due today', 'Overdue']);

    // The link opens this one choice, and only for the member it was made for.
    const someoneElse = await person();
    const forged = `${someoneElse.id}.${token!.split('.')[1]}`;
    expect((await choose({ token: forged, remindBeforeDue: false })).status).toBe(404);
    expect((await choose({ token: 'nonsense', remindBeforeDue: false })).status).toBe(404);
    const gone = preferenceToken('test-secret-test-secret-test-secret-123456', randomUUID());
    expect((await choose({ token: gone, remindBeforeDue: false })).status).toBe(404);
    const on = await choose({ token, remindBeforeDue: true });
    expect(on.body).toEqual({ remindBeforeDue: true });
  });

  it('does not send a reminder that was turned off while it waited', async () => {
    const member = await person();
    await loanDue(member.id, '2040-04-10T10:00:00Z');
    clock.set('2040-04-08T09:00:00Z');
    await plan();
    await ok(
      send('patch', `/members/${member.id}`, { version: member.version, remindBeforeDue: false }),
    );
    await drain();
    expect(mailer.to(member.email)).toEqual([]);
  });

  it('puts a member without an e-mail address on the desk list until someone tells them', async () => {
    const member = await person({ email: undefined });
    expect(member.email).toBeNull();
    const loan = await loanDue(member.id, '2041-04-10T10:00:00Z');
    await runAt('2041-04-10T09:00:00Z');
    expect(await toTell(member.id)).toMatchObject([{ kind: 'due_today', deskReason: 'no_email' }]);

    // A later reminder takes the place of the older one, so the desk sees one line per loan.
    await runAt('2041-04-13T09:00:00Z');
    const [waiting, ...more] = await toTell(member.id);
    expect(waiting).toMatchObject({ kind: 'overdue', bookTitle: loan.book.title });
    expect(more).toEqual([]);

    const told = await ok(send('post', `/notices/${waiting!.id}/told`));
    expect(told).toMatchObject({ status: 'told' });
    expect(await toTell(member.id)).toEqual([]);
    const twice = await send('post', `/notices/${waiting!.id}/told`);
    expect(twice.status).toBe(409);

    await runAt('2041-04-20T09:00:00Z');
    expect(await toTell(member.id)).toHaveLength(1);
    await ok(send('post', `/loans/${loan.id}/return`));
    expect(await toTell(member.id)).toEqual([]);
  });

  it('leaves a suspended member to the desk instead of e-mailing them', async () => {
    const member = await person();
    await loanDue(member.id, '2042-04-10T10:00:00Z');
    await ok(send('patch', `/members/${member.id}`, { version: 1, status: 'suspended' }));
    await runAt('2042-04-13T09:00:00Z');
    expect(mailer.to(member.email)).toEqual([]);
    expect(await toTell(member.id)).toMatchObject([{ kind: 'overdue', deskReason: 'suspended' }]);
  });

  it('works without a mail server: everything is for the desk, and nothing is sent later', async () => {
    mailer.configured = false;
    const member = await person();
    await loanDue(member.id, '2043-04-10T10:00:00Z');
    await runAt('2043-04-10T09:00:00Z');
    expect(await toTell(member.id)).toMatchObject([{ deskReason: 'no_mail_server' }]);
    mailer.configured = true;
    await runAt('2043-04-10T10:00:00Z');
    expect(mailer.to(member.email)).toEqual([]);
  });
});

describe('a reserved book', () => {
  /** A book on loan with members queueing for it. */
  async function queueFor(...members: Person[]) {
    const holder = await makeMember(ctx, librarian);
    const book = await makeBook(ctx, librarian, genreId);
    const loan = await ok(send('post', '/loans', { memberId: holder.id, bookId: book.id }));
    const holds: { id: string }[] = [];
    for (const m of members) {
      holds.push(await ok(send('post', '/holds', { memberId: m.id, bookId: book.id })));
    }
    return { loan, book, holds };
  }

  it('tells the member that it is ready and until when it is kept', async () => {
    const member = await person();
    const { loan, book, holds } = await queueFor(member);
    await ok(send('post', `/loans/${loan.id}/return`));
    await drain();
    await drain();
    expect(mailer.to(member.email)).toEqual(['Ready to pick up']);
    const { expiresAt } = await ok(send('get', `/holds/${holds[0]!.id}`));
    const day = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Addis_Ababa',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(new Date(expiresAt));
    expect(mailer.sent[0]!.text).toContain(book.title);
    expect(mailer.sent[0]!.text).toContain(`${day} at `);
  });

  it('says nothing when the hold was cancelled first', async () => {
    const member = await person();
    const { loan, holds } = await queueFor(member);
    await ok(send('post', `/loans/${loan.id}/return`));
    await ok(send('post', `/holds/${holds[0]!.id}/cancel`));
    await drain();
    expect(mailer.to(member.email)).toEqual([]);
  });

  it('does not get in the way of the desk: a return and the same member asking again, at once', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const member = await person();
      const { loan, book } = await queueFor(member);
      const again = { memberId: member.id, bookId: book.id };
      const answers = await Promise.all([
        send('post', `/loans/${loan.id}/return`),
        ...Array.from({ length: 4 }, () => send('post', '/holds', again)),
      ]);
      statuses.push(...answers.map((r) => r.status));
      expect(answers[0]!.status).toBe(200);
    }
    // The second request is refused politely; neither side is broken off by a deadlock.
    expect(statuses.filter((s) => s >= 500)).toEqual([]);
  });

  it('passes an unclaimed copy on and tells the next member, without anyone at the desk', async () => {
    const [first, second] = [await person(), await person()];
    const { loan } = await queueFor(first, second);
    await ok(send('post', `/loans/${loan.id}/return`));
    await drain();
    clock.set(new Date(Date.now() + 3 * DAY + HOUR).toISOString());
    await releaseHolds();
    await drain();
    expect(mailer.to(first.email)).toEqual(['Ready to pick up']);
    expect(mailer.to(second.email)).toEqual(['Ready to pick up']);
  });
});

describe('when a message does not get through', () => {
  /** A member with one reminder waiting to be sent. */
  async function waiting(year: number) {
    const member = await person();
    await loanDue(member.id, `${year}-04-10T10:00:00Z`);
    clock.set(`${year}-04-13T09:00:00Z`);
    await plan();
    return member;
  }
  const due = (id: number) =>
    ctx.pool.query(`update outbox_events set next_attempt_at = now() where id = $1`, [id]);

  it('tries a refused one again with growing pauses, then keeps it with the reason', async () => {
    const member = await waiting(2044);
    mailer.mode = 'refuse';
    const pauses: number[] = [];
    for (let i = 1; i <= 7; i += 1) {
      await drain();
      const [event] = await eventsOf(member.id);
      expect(event).toMatchObject({
        attempts: i,
        status: i < 7 ? 'pending' : 'failed',
        last_error: '550 mailbox unavailable',
        processed_at: null,
      });
      pauses.push(Math.round((event.next_attempt_at.getTime() - Date.now()) / 1000 / 30));
      await drain(); // not due yet: no try is spent
      expect((await eventsOf(member.id))[0].attempts).toBe(i);
      await due(event.id);
    }
    expect(pauses.slice(0, 6)).toEqual([1, 4, 16, 64, 256, 720]);
    await drain();
    const [failed] = await eventsOf(member.id);
    expect(failed.attempts).toBe(7);

    // The desk can tell the member meanwhile, and the administrator sees why.
    expect(await toTell(member.id)).toHaveLength(1);
    const list = await ok(send('get', '/outbox-events?status=attention', undefined, admin));
    expect(list.items).toContainEqual(
      expect.objectContaining({ id: Number(failed.id), memberId: member.id, kind: 'overdue' }),
    );
    expect((await send('get', '/outbox-events')).status).toBe(403);
    expect((await send('post', `/outbox-events/${failed.id}/retry`)).status).toBe(403);

    mailer.mode = 'accept';
    await ok(send('post', `/outbox-events/${failed.id}/retry`, undefined, admin));
    await drain();
    expect(mailer.to(member.email)).toEqual(['Overdue']);
    expect(await noticesOf(member.id)).toMatchObject([{ status: 'sent' }]);
    const again = await send('post', `/outbox-events/${failed.id}/retry`, undefined, admin);
    expect(again.status).toBe(409);
  });

  it('never sends a second copy by itself when nobody can know whether the first went out', async () => {
    const member = await waiting(2045);
    mailer.mode = 'hang-up';
    await drain();
    mailer.mode = 'accept';
    await drain();
    const [event] = await eventsOf(member.id);
    expect(event.status).toBe('uncertain');
    expect(mailer.to(member.email)).toEqual([]);
    await ok(send('post', `/outbox-events/${event.id}/dismiss`, undefined, admin));
    await drain();
    expect((await eventsOf(member.id))[0].status).toBe('dismissed');
    expect(mailer.to(member.email)).toEqual([]);
    const audit = await ctx.pool.query(
      `select action from audit_log where entity_type = 'outbox-event' and entity_id = $1`,
      [event.id],
    );
    expect(audit.rows).toEqual([{ action: 'outbox.dismissed' }]);
  });

  it('recovers from a process that died: sends what was not handed over, asks about what was', async () => {
    const [safe, unknown] = [await waiting(2046), await waiting(2047)];
    const died = (memberId: string, handedOver: string) =>
      ctx.pool.query(
        `update outbox_events set status = 'sending', attempts = 1, lock_token = gen_random_uuid(),
           locked_until = now() - interval '1 second', handed_over_at = ${handedOver}
          where notice_id in (select id from member_notices where member_id = $1)`,
        [memberId],
      );
    await died(safe.id, 'null');
    await died(unknown.id, 'now()');
    clock.set('2046-04-13T10:00:00Z');
    await drain();
    expect(mailer.to(safe.email)).toEqual(['Overdue']);
    expect((await eventsOf(unknown.id))[0].status).toBe('uncertain');
    expect(mailer.to(unknown.email)).toEqual([]);
  });

  it('closes events nobody needs a message about, and old ones at the cut-off', async () => {
    const member = await person();
    const loan = await loanDue(member.id, '2048-04-10T10:00:00Z');
    const created = () =>
      ctx.pool.query(
        `select status, processed_at, last_error from outbox_events
          where topic = 'loan.created' and payload->>'loanId' = $1`,
        [loan.id],
      );
    // The migration that turned the dispatcher on, run on an event nobody has read yet.
    const cutOff = new URL('../drizzle/0005_outbox_cut_off.sql', import.meta.url);
    const client = await ctx.pool.connect();
    try {
      await client.query('begin');
      await client.query(readFileSync(cutOff, 'utf8'));
      const { rows } = await client.query(
        `select count(*)::int as open from outbox_events where processed_at is null`,
      );
      expect(rows[0].open).toBe(0);
      await client.query('rollback');
    } finally {
      client.release();
    }
    expect((await created()).rows[0]).toMatchObject({ status: 'pending', processed_at: null });
    await drain();
    expect((await created()).rows[0]).toMatchObject({ status: 'skipped' });
    expect(mailer.sent).toEqual([]);
  });
});
