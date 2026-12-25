# Backup and restore

How to copy the library's database, how to know that the copy can be used, and what to do when the
database is lost.

## What you need

- This repository and Node 24.
- PostgreSQL's client tools (`pg_dump`, `pg_restore`, `psql`) in the server's version or newer. Not on
  the PATH: set `PG_BIN_DIR` to their folder. PostgreSQL in Docker: set `BACKUP_PG_CONTAINER` to the
  container's name, and the tools inside it are used.
- `DATABASE_URL` as the owner of the tables, the one migrations use.

`backup` and `restore` need no `pnpm install`. `rehearse` also starts the API, so it does.

## Back up, every day

```sh
DATABASE_URL=postgres://... node scripts/backup/backup.mjs --to /var/backups/library
```

The desk can go on working. The command ends with `read back and checked` and exit code 0. Anything else
is a failure: it starts with `FAILED:`, the exit code is 1, and no half-made backup is left behind.
Whatever was lent or returned after the newest backup is lost with the database, so run it at least once
a day after closing, from `cron` or Task Scheduler, and have a failure reach a person.

The newest 14 backups stay, and the newest of each of the last 12 months (`--keep`, `--keep-monthly`). A
damaged one is reported, not counted and never removed. If a new backup holds fewer loans, members or
audit records than the last one, it is kept, nothing old is removed and the command fails, so that
somebody looks.

**Keep a copy somewhere else**, on an encrypted disk or storage only staff can open: a backup holds
members' names, addresses and loans, and the staff's password hashes. Check a copy where it is now, with
no database at hand:

```sh
node scripts/backup/restore.mjs --check /media/disk/library_library_2026-12-25T18-00-00Z
```

The API's settings (`JWT_SECRET`, mail server and the rest) are not in the backup. Keep them separately.

## Prove it, twice a year and after every upgrade

```sh
DATABASE_URL=postgres://... REHEARSAL_EMAIL=you@example.com REHEARSAL_PASSWORD='...' \
  pnpm rehearse --to /var/backups/library
```

This makes a normal backup, restores it into a scratch database on the same server, and checks:

- every table, row for row, and every constraint, index and trigger;
- that the audit log still refuses changes, and a copy still cannot be on loan twice;
- that the API starts on the copy and a real person can sign in.

Then it drops the scratch database. The real one is only read, and the API on the copy sends no messages.
The account needs a password here; without one the sign-in is reported as not checked. The database user
must be allowed to create databases.

`pnpm drill` does the same with a library it makes up, and tries damaged backups too. CI runs it.

## After losing the database

1. **Stop the API**, so nothing is written while you work.
2. Restore the newest good backup under the usual name. On a new server, `--create-roles` makes the
   database roles it lacks (they come back without a password; set one):

   ```sh
   DATABASE_URL=postgres://...@localhost:5432/postgres \
     node scripts/backup/restore.mjs <backup folder> --into library --create-roles
   ```

   When a damaged `library` is still there, add `--replace library`. It is not deleted: it is renamed to
   `library_before_restore_<date>`, and you drop it when you no longer need it.

3. The command only says `Restored into the database` when the copy holds exactly what was backed up.
4. **Start the API** and sign in. Everyone was signed out. Staff disabled after the backup are active
   again: look at **Staff**.
5. Enter what happened after the backup: the date under **Loans** shows where to go on from. Books on the
   shelf that the system says are out come back with **Return**.
6. Look at **Message delivery**. Messages that were waiting when the backup was made are held back there,
   because they have probably gone out since: close them, or send them again. A reminder that went out
   after the backup, on the same day, can go out a second time.
7. Make a new backup. Its first run may say that it holds less than the one before; that is expected
   once: run it with `--accept-smaller`.

## Trying things on a copy

Restore without `--into` and you get a new database with the date in its name. When you start an API on
it, set `OUTBOX_POLL_MS=0` and `REMINDER_POLL_MS=0` and leave `SMTP_URL` out: the members in it are real,
and the copy would write to them.
