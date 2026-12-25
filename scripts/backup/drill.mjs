/**
 * The restore drill: proof, from nothing, that the library survives losing its database.
 *
 *   pnpm drill                                     starts PostgreSQL 18 in Docker for itself
 *   DATABASE_URL=postgres://user:pass@host:5432/library_drill pnpm drill      uses a server you have
 *
 * It sets a library up through the real API and rehearses a backup while the desk is lending. Then it
 * breaks backups on purpose, and every bad one must be refused. Last, it loses records and puts the
 * backup in the place of the damaged database.
 *
 * The database name must end in `_drill`. That database and its copies are dropped and recreated;
 * nothing else on the server is touched.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { root, withApi } from './api.mjs';
import { say } from './cli.mjs';
import { fingerprint } from './fingerprint.mjs';
import { ident, literal, Postgres } from './postgres.mjs';
import { sha256 } from './store.mjs';

const ADMIN = { email: 'admin@drill.test', password: randomBytes(18).toString('hex') };
const work = mkdtempSync(path.join(tmpdir(), 'library-drill-'));
const folder = path.join(work, 'backups');
const results = [];

function check(name, ok, detail = '') {
  results.push(ok);
  say(`${ok ? '  ok  ' : ' FAIL '} ${name}${ok || !detail ? '' : `  -> ${detail}`}`);
}

/** With no DATABASE_URL, use the development PostgreSQL from compose.dev.yml, tools included. */
function ensureServer() {
  if (process.env.DATABASE_URL) return;
  const compose = ['compose', '-f', path.join(root, 'compose.dev.yml')];
  say('No DATABASE_URL: starting PostgreSQL with Docker');
  const up = spawnSync('docker', [...compose, 'up', '-d', '--wait'], { encoding: 'utf8' });
  if (up.status !== 0) {
    throw new Error(`Set DATABASE_URL, or start Docker:\n${up.error?.message ?? up.stderr}`);
  }
  const id = spawnSync('docker', [...compose, 'ps', '-q', 'postgres'], { encoding: 'utf8' });
  process.env.BACKUP_PG_CONTAINER = id.stdout.trim();
  process.env.DATABASE_URL = 'postgres://library:library@localhost:5432/library_drill';
}

/** Run one of the commands the way a person would, and keep what it said. */
function command(script, args = [], env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, script), ...args], {
      cwd: root,
      env: { ...process.env, ...env },
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ ok: code === 0, output: output.trim() }));
  });
}
const restore = (...args) => command('scripts/backup/restore.mjs', args);

async function must(promise, what) {
  const r = await promise;
  if (!r.ok) throw new Error(`${what} failed:\n${r.output}`);
}

const urlFor = (database) => {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${database}`;
  return url.toString();
};

/** The desk: signs in and makes calls that must succeed. */
async function desk(api) {
  const call = async (method, route, body, token) => {
    const res = await fetch(`${api}${route}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };
  const session = (await call('POST', '/auth/login', ADMIN)).json;
  const ask = async (method, route, body) => {
    const r = await call(method, route, body, session?.accessToken);
    if (r.status >= 300) throw new Error(`${route}: ${r.status} ${JSON.stringify(r.json)}`);
    return r.json;
  };
  return { session, call, get: (r) => ask('GET', r), post: (r, body = {}) => ask('POST', r, body) };
}

/** Members, books, loans, a fine, a queue, and a message that is still waiting to be sent. */
async function openLibrary({ post }, postgres) {
  const genre = await post('/genres', { name: 'Fiction ልብ ወለድ' });
  const book = (title, copies) =>
    post('/books', { title, authors: ['Ada'], genreId: genre.id, copies });
  const popular = await book('Fikir Eske Mekabir', 1);
  const stock = await book('A shelf of copies', 40);
  const member = (name, extra) => post('/members', { name, ...extra });
  const [alice, bob] = [
    await member('Alice', { email: 'alice@drill.test' }),
    await member('Bob', { email: 'bob@drill.test' }),
  ];
  await member('Dee, who has no e-mail address');
  const lend = (memberId, bookId) => post('/loans', { memberId, bookId });
  const late = await lend(alice.id, popular.id);
  await postgres.withSession((s) =>
    s.exec(`update loans set borrowed_at = now() - interval '20 days', due_at = now() - interval '2 days'
             where id = ${literal(late.id)}`),
  );
  await post('/holds', { memberId: bob.id, bookId: popular.id });
  const back = await post(`/loans/${late.id}/return`);
  if (back.fine === null) throw new Error('The late return charged no fine');
  await lend(alice.id, stock.id);
  return { stock, member, lend };
}

/** A copy of a backup to damage, with its checksums made right again when asked. */
async function damagedCopy(source, name, damage, { fixChecksums = false } = {}) {
  const dir = path.join(work, 'damaged', name);
  cpSync(source, dir, { recursive: true });
  damage(dir);
  if (fixChecksums) {
    const lines = [];
    for (const f of ['database.dump', 'manifest.json']) {
      lines.push(`${await sha256(path.join(dir, f))}  ${f}\n`);
    }
    writeFileSync(path.join(dir, 'SHA256SUMS'), lines.join(''));
  }
  return dir;
}

function editManifest(dir, change) {
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  change(manifest);
  writeFileSync(file, JSON.stringify(manifest));
}

async function main() {
  ensureServer();
  const postgres = Postgres.fromEnv();
  const source = postgres.connection.database;
  if (!/^[a-z0-9_]+_drill$/.test(source)) {
    throw new Error(`Refusing to use "${source}": the drill's database name must end in _drill`);
  }
  const server = postgres.on('postgres');
  /** The drill's own databases, and scratch copies that a rehearsal should have dropped. */
  const databases = () =>
    server.withSession(async (s) =>
      (
        await s.query(
          `select datname as name from pg_database
            where datname = ${literal(source)} or datname like ${literal(`${source.replaceAll('_', '\\_')}\\_%`)}
            order by 1`,
        )
      ).map((r) => r.name),
    );
  const scratchCopies = () =>
    server.withSession((s) =>
      s.query(`select datname from pg_database where datname like 'library\\_rehearsal\\_%'`),
    );
  const dropAll = async () => {
    const names = await databases();
    await server.withSession(async (s) => {
      for (const name of names) await s.exec(`drop database ${ident(name)} with (force)`);
    });
  };

  say(`Restore drill on "${source}"\n\n1. A library at work`);
  await dropAll();
  try {
    await server.withSession((s) => s.exec(`create database ${ident(source)}`));
    await prepareOldServer(postgres);
    await must(command('apps/api/dist/db/migrate.js'), 'the migrations');
    await must(
      command('apps/api/dist/bootstrap-admin.js', [], {
        ADMIN_EMAIL: ADMIN.email,
        ADMIN_PASSWORD: ADMIN.password,
      }),
      'creating the administrator',
    );

    let before;
    await withApi(urlFor(source), async (api) => {
      const staff = await desk(api);
      before = staff.session;
      const { stock, member, lend } = await openLibrary(staff, postgres);
      check('loans, a fine, a queue and a waiting message are in the database', true);

      say('\n2. One command: back up, restore beside it, check, sign in');
      const already = (await scratchCopies()).length;
      let open = true;
      let lentMeanwhile = 0;
      const lending = (async () => {
        while (open && lentMeanwhile < 30) {
          const visitor = await member(`Visitor ${lentMeanwhile}`);
          await lend(visitor.id, stock.id);
          lentMeanwhile += 1;
        }
      })();
      const rehearsed = await command('scripts/backup/rehearse.mjs', ['--to', folder], {
        REHEARSAL_EMAIL: ADMIN.email,
        REHEARSAL_PASSWORD: ADMIN.password,
      }).finally(() => (open = false));
      await lending;
      for (const line of rehearsed.output.split('\n')) say(`        ${line}`);
      check('the rehearsal succeeds', rehearsed.ok, rehearsed.output);
      check(`the desk went on lending (${lentMeanwhile} loans meanwhile)`, lentMeanwhile > 0);
      for (const words of [
        'rows are exactly what was backed up',
        'constraints and indexes',
        'refuses a changed audit record',
        'refuses a second open loan of one copy',
        'a real sign-in works',
      ]) {
        check(`it proved: ${words}`, rehearsed.output.includes(words));
      }
      check('it left no scratch database behind', (await scratchCopies()).length === already);
      const wrong = await command(
        'scripts/backup/rehearse.mjs',
        ['--to', path.join(work, 'other')],
        {
          REHEARSAL_EMAIL: ADMIN.email,
          REHEARSAL_PASSWORD: 'not the password',
        },
      );
      check(
        'and it fails, and cleans up, when nobody can sign in',
        !wrong.ok &&
          wrong.output.includes('sign-in failed') &&
          (await scratchCopies()).length === already,
        wrong.output,
      );
    });

    say('\n3. Bad backups');
    const good = path.join(folder, readdirSync(folder)[0]);
    const listed = JSON.stringify(await databases());
    const refuses = async (what, run, words) => {
      const r = await run;
      const same = JSON.stringify(await databases()) === listed;
      check(what, !r.ok && r.output.includes(words) && same, r.output);
    };
    const into = ['--into', `${source}_copy`];
    const dumpOf = (dir) => path.join(dir, 'database.dump');
    const flipped = await damagedCopy(good, 'flipped', (dir) => {
      const bytes = readFileSync(dumpOf(dir));
      bytes[Math.floor(bytes.length / 2)] ^= 0xff;
      writeFileSync(dumpOf(dir), bytes);
    });
    await refuses('one changed byte', restore(flipped, ...into), 'checksum of database.dump');
    const short = await damagedCopy(good, 'short', (dir) => truncateSync(dumpOf(dir), 30_000), {
      fixChecksums: true,
    });
    await refuses(
      'half a dump, even with a matching checksum, and nothing is left behind',
      restore(short, ...into),
      'pg_restore failed',
    );
    const lostLoan = await damagedCopy(
      good,
      'lost-loan',
      (dir) =>
        editManifest(dir, (m) => {
          m.contents.tables.find((t) => t.table === 'public.loans').rows += 1;
        }),
      { fixChecksums: true },
    );
    await refuses('a copy that lost a loan', restore(lostLoan, ...into), 'public.loans has');
    const lostRule = await damagedCopy(
      good,
      'lost-rule',
      (dir) =>
        editManifest(dir, (m) => {
          m.contents.rules.push({
            table: 'loans',
            name: 'a_rule',
            rule: 'CHECK (true)',
            holds: true,
          });
          m.contents.guards.push({ table: 'public.loans', name: 'a_guard', enabled: true });
        }),
      { fixChecksums: true },
    );
    await refuses(
      'a copy that lost a constraint or a guard',
      restore(lostRule, ...into),
      'missing rule loans: a_rule',
    );
    await refuses(
      'overwriting a database that holds data',
      restore(good, '--into', source),
      'already holds data',
    );

    say('\n4. Records are lost, and the backup takes the place of the database');
    const manifest = JSON.parse(readFileSync(path.join(good, 'manifest.json'), 'utf8'));
    await postgres.withSession((s) =>
      s.exec('truncate outbox_events, member_notices, fines, holds, loans'),
    );
    const shrunken = await command('scripts/backup/backup.mjs', ['--to', folder, '--keep', '1']);
    check(
      'a backup of the damaged database says so, and no older one is removed',
      !shrunken.ok &&
        shrunken.output.includes('holds less than') &&
        readdirSync(folder).length === 2,
      shrunken.output,
    );
    const replaced = await restore(good, '--into', source, '--replace', source);
    check('the restore succeeds', replaced.ok, replaced.output);
    const kept = (await databases()).filter((n) => n.startsWith(`${source}_before_restore_`));
    check('the damaged database is kept under another name', kept.length === 1);
    const print = await postgres.withSession(fingerprint);
    const rows = (p) =>
      JSON.stringify(
        p.tables.filter((t) => t.table !== 'public.refresh_tokens').map((t) => [t.table, t.rows]),
      );
    check('every table has its rows again', rows(print) === rows(manifest.contents));

    await withApi(urlFor(source), async (api) => {
      const staff = await desk(api);
      check('staff sign in and the desk opens', Boolean(staff.session?.accessToken));
      const old = await staff.call('POST', '/auth/refresh', { refreshToken: before.refreshToken });
      check(
        'a session from before the backup no longer works',
        old.status === 401,
        `${old.status}`,
      );
      const held = await staff.get('/outbox-events?status=attention');
      check(
        'the message that was waiting is held back for an administrator, not sent again',
        held.items.length === 1 && held.items[0].kind === 'hold_ready',
        JSON.stringify(held.items),
      );
      const { items } = await staff.get('/holds?status=ready');
      const loan = await staff.post('/loans', {
        memberId: items[0].memberId,
        bookId: items[0].bookId,
      });
      check(
        'the member who was waiting still gets the reserved copy',
        loan.barcode === items[0].barcode,
      );
    });
  } finally {
    await dropAll();
  }
}

/** PostgreSQL 18 has uuidv7(); an older local server gets an equivalent for the drill. */
async function prepareOldServer(postgres) {
  await postgres.withSession(async (s) => {
    const [{ v }] = await s.query("select current_setting('server_version_num')::int as v");
    if (v >= 180000) return;
    await s.exec(`create function uuidv7() returns uuid language sql volatile as $$
      select encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid()) placing
        substring(int8send((extract(epoch from clock_timestamp()) * 1000)::bigint) from 3) from 1 for 6), 52, 1), 53, 1), 'hex')::uuid $$`);
  });
}

const started = Date.now();
try {
  await main();
} catch (error) {
  check('the drill ran to its end', false, error.stack ?? String(error));
} finally {
  rmSync(work, { recursive: true, force: true });
  const passed = results.filter(Boolean).length;
  const seconds = Math.round((Date.now() - started) / 1000);
  say(`\n${passed}/${results.length} checks passed in ${seconds} seconds`);
  process.exitCode = passed === results.length ? 0 : 1;
}
