# ADR 0006: messages to members, once each

Status: accepted

## Context

Lending, returning and the hold queue write to `outbox_events` in the transaction that makes the
change, and nothing read it. Members were never told that a book was due, late, or waiting for them.

## Decision

**What is said is a row; sending it is an event.** `member_notices` holds one row per message: due
soon, due today, overdue (first, second, ...) or ready to pick up. Its outbox event carries the state of
the sending. Both are written in one transaction.

**Once each, by the database.** A unique index allows one reminder of each kind and step per loan and
due date, and one message per pickup. The planner can therefore run as often as it likes, in several
processes, and keeps no state. A renewal or a changed due date is a new due date, so it starts again.

**The library's day.** Due dates become calendar days in `LIBRARY_TIME_ZONE`, and reminders are planned
from `REMINDER_FROM_HOUR` on. By default: 2 days before, on the day, and 3 and 10 days after. An
overdue reminder that was missed on its day still goes out on the next two, and after that no more.

**Written when it is sent.** The words come from what is true at that moment. A reminder that waited
while the book came back, the loan was renewed, the hold was closed or a later reminder overtook it is
closed with that reason. A fine is mentioned only because `POLICY.finePerDayMinor` charges one.

**One claim, one e-mail.** A dispatcher inside the API process sends the events:

1. One event is claimed with `FOR UPDATE SKIP LOCKED`, under a fresh token and a five-minute limit, and
   the claim is committed. Two processes never hold the same event.
2. The e-mail is written.
3. "Handed over" is committed, and only then does the mail server get the e-mail.
4. The result is committed.

A mail server and a database cannot commit together. A process that dies before step 3 has sent
nothing, so the event is tried again. One that dies between 3 and 4 may have sent it: the event becomes
`uncertain`, is not sent again by itself, and waits for an administrator. We prefer a rare question to
a member getting everything twice. A normal restart lets the e-mail in hand finish first.

A certain refusal is tried seven times, with pauses of 30 seconds, 2, 8 and 32 minutes, 2 hours and 6
hours, and is then kept as `failed` with the reason. Administrators send failed and uncertain ones again
or close them under Message delivery; both are in the audit log.

**The desk tells whoever cannot be e-mailed.** A member's e-mail address is now optional. Members without
one, suspended members (a person should decide what to say to them), messages that failed for good, and
everything when no mail server is configured appear on the desk's list with the words to use, until
someone says they told the member or it no longer matters.

**The first reminder is the member's choice.** Members have no account (ADR 0001), so the reminder before
the due date carries a signed link to that one choice, and staff can set it too. Opening the link changes
nothing, because mail programs open links by themselves; the button does. Notices on the day and
afterwards cannot be turned off.

**The cut-off.** Migration `0005_outbox_cut_off` closes every event recorded before this change, so the
first start sends nothing about old loans and holds. Loans already overdue then get a reminder only if
they are inside the three-day window of one; the rest stay on the overdue report. Without a mail server
messages are for the desk and are not kept for later, so configuring mail does not send a backlog.

## Consequences

- The planner also releases reserved copies whose pickup time has passed, once a minute. ADR 0003 left
  that to the next action at the desk; now the next member in line hears about it at once.
- The loops run in every API process. Set `OUTBOX_POLL_MS` and `REMINDER_POLL_MS` to 0 to keep them out
  of one.
- Changing `JWT_SECRET` ends the links in reminders already sent; members can still ask the desk.
- The text and the address of each message are kept with the member's record.
