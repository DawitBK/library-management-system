/**
 * Prove that a backup of this database can be used, in one command:
 *
 *   DATABASE_URL=postgres://... node scripts/backup/rehearse.mjs --to <folder>
 *
 * It backs the database up (that backup is a normal one and is kept), restores it into a scratch
 * database beside it, checks the copy (row counts and content, constraints, the append-only audit log,
 * one open loan per copy), starts the API on the copy and signs in, and drops the scratch database.
 *
 * For the sign-in, give a staff account in REHEARSAL_EMAIL and REHEARSAL_PASSWORD. The original
 * database is only read, and the API on the copy sends no messages.
 * See docs/backup-and-restore.md. Needs a build of the API first (`pnpm rehearse` does it).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { root, withApi } from './api.mjs';
import { runCommand, say } from './cli.mjs';
import { BackupError, ident, literal, Postgres } from './postgres.mjs';
import { stamp } from './store.mjs';

/** Run one of the other commands, show what it says, and return it. */
function command(script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, script), ...args], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', (d) => {
      output += d;
      process.stdout.write(d);
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(output) : reject(new BackupError(`${path.basename(script)} failed`)),
    );
  });
}

/** Every attempt runs in a transaction that is rolled back, so even a missing guard changes nothing. */
async function mustRefuse(copy, what, statement, words) {
  const said = await copy
    .withSession((s) => s.exec(`begin; ${statement}; rollback`))
    .then(
      () => 'it was accepted',
      (error) => error.message,
    );
  if (!said.includes(words)) throw new BackupError(`The copy did not refuse ${what}: ${said}`);
  say(`Checked: the copy refuses ${what}`);
}

async function checkRules(copy) {
  const [has] = await copy.withSession((s) =>
    s.query(`select exists (select 1 from audit_log) as audit,
                    exists (select 1 from loans where returned_at is null) as loans`),
  );
  if (!has.audit) throw new BackupError('The audit log is empty. Is this the right database?');
  await mustRefuse(
    copy,
    'a changed audit record',
    `update audit_log set actor = 'x'`,
    'append-only',
  );
  await mustRefuse(copy, 'a deleted audit record', 'delete from audit_log', 'append-only');
  await mustRefuse(copy, 'an emptied audit log', 'truncate audit_log', 'append-only');
  if (!has.loans) return say('  --   a second loan of one copy: NOT CHECKED, nothing is on loan');
  await mustRefuse(
    copy,
    'a second open loan of one copy',
    `insert into loans (copy_id, member_id, due_at, issued_by)
       select copy_id, member_id, now() + interval '1 day', issued_by from loans where returned_at is null limit 1`,
    'loans_one_open_per_copy',
  );
}

async function signIn(api, email, password) {
  const res = await fetch(`${api}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) throw new BackupError(`The sign-in failed on the copy (${res.status})`);
  const { accessToken } = await res.json();
  const headers = { authorization: `Bearer ${accessToken}` };
  const summary = await fetch(`${api}/reports/summary`, { headers });
  if (!summary.ok) throw new BackupError(`The desk did not open on the copy (${summary.status})`);
  const { titles, members, openLoans } = await summary.json();
  say(
    `Checked: a real sign-in works, and the desk shows ${titles} titles, ${members} members and ${openLoans} open loans`,
  );
}

await runCommand(async () => {
  const { values } = parseArgs({
    options: { to: { type: 'string' }, 'maintenance-db': { type: 'string', default: 'postgres' } },
  });
  const postgres = Postgres.fromEnv();
  const { REHEARSAL_EMAIL: email, REHEARSAL_PASSWORD: password } = process.env;
  const made = await command('scripts/backup/backup.mjs', values.to ? ['--to', values.to] : []);
  const backup = /^Backed up ".*" to (.+)$/m.exec(made)?.[1];
  if (!backup) throw new BackupError('The backup command did not say where the backup is');

  const scratch = `library_rehearsal_${stamp(new Date()).replace(/\D/g, '')}_${process.pid}`;
  const server = postgres.on(values['maintenance-db']);
  try {
    await command('scripts/backup/restore.mjs', [
      backup,
      '--into',
      scratch,
      '--maintenance-db',
      values['maintenance-db'],
    ]);
    await checkRules(postgres.on(scratch));
    const url = new URL(process.env.DATABASE_URL);
    url.pathname = `/${scratch}`;
    await withApi(url.toString(), async (api) => {
      say('Checked: the API starts on the copy');
      if (email && password) await signIn(api, email, password);
      else say('  --   a sign-in: NOT CHECKED, set REHEARSAL_EMAIL and REHEARSAL_PASSWORD');
    });
  } finally {
    await server.withSession(async (s) => {
      const [{ there }] = await s.query(
        `select exists (select 1 from pg_database where datname = ${literal(scratch)}) as there`,
      );
      if (there) await s.exec(`drop database ${ident(scratch)} with (force)`);
    });
  }
  say(`\nThis backup can be restored: ${backup}`);
  say('The scratch database was dropped again');
});
