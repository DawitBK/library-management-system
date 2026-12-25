/**
 * End-to-end smoke test of the whole stack as people use it: a real PostgreSQL database, the built
 * API, the built web app, and HTTP between them. An administrator sets the library up, the public
 * browses the catalogue (and search engines are told the right things), the desk lends, queues a
 * hold, returns, hands the held copy to the right member and charges a fine, members get their
 * reminders by e-mail (from a mail server inside this script) or at the desk, and every door a
 * librarian must not walk through is tried.
 *
 *   DATABASE_URL=postgres://user:pass@host:5432/library_smoke node scripts/smoke.mjs
 *
 * Needs a build first. The database name must end in `_smoke`; it is dropped and recreated.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pg = createRequire(path.join(root, 'apps/api/package.json'))('pg');
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const dbName = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
if (!dbName.endsWith('_smoke'))
  throw new Error(`Refusing to recreate "${dbName}": it must end in _smoke`);

const API_PORT = 3100;
const WEB_PORT = 3101;
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const ADMIN = { email: 'admin@smoke.test', password: 'a long smoke passphrase' };
const LIBRARIAN = { email: 'librarian@smoke.test', password: 'another long smoke passphrase' };

const children = [];
let failures = 0;
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok });
  if (!ok) failures += 1;
  process.stdout.write(
    `${ok ? '  ok  ' : ' FAIL '} ${name}${ok || !detail ? '' : `  -> ${detail}`}\n`,
  );
}

function run(file, args, env) {
  const r = spawnSync(process.execPath, [file, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`${file} failed:\n${r.stdout}\n${r.stderr}`);
}

function start(name, file, args, env, cwd = root) {
  const child = spawn(process.execPath, [file, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  child.on('exit', (code) => {
    if (code && code !== 0 && code !== null)
      process.stdout.write(`${name} exited ${code}\n${log.slice(-2000)}\n`);
  });
  children.push(child);
  return () => log;
}

/** A mail server that accepts everything and keeps it. */
async function mailServer() {
  const messages = [];
  const server = createServer((socket) => {
    let buffer = '';
    let inMessage = false;
    socket.on('error', () => {});
    socket.write('220 smoke\r\n');
    socket.on('data', (data) => {
      buffer += data;
      for (;;) {
        const mark = inMessage ? '\r\n.\r\n' : '\r\n';
        const end = buffer.indexOf(mark);
        if (end < 0) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + mark.length);
        if (inMessage) messages.push(parseMail(text));
        inMessage = !inMessage && text === 'DATA';
        socket.write(inMessage ? '354 go on\r\n' : '250 ok\r\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  return { url: `smtp://127.0.0.1:${server.address().port}`, messages };
}

const unquote = (text) =>
  Buffer.from(
    text.replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))),
    'latin1',
  ).toString('utf8');

function parseMail(raw) {
  const split = raw.indexOf('\r\n\r\n');
  const head = raw.slice(0, split).replace(/\r\n[ \t]+/g, ' ');
  const header = (name) => new RegExp(`^${name}: (.*)$`, 'im').exec(head)?.[1].trim() ?? '';
  const subject = header('Subject')
    .replace(/\?= =\?/g, '?==?')
    .replace(/=\?UTF-8\?Q\?(.*?)\?=/g, (_, text) => unquote(text.replaceAll('_', ' ')));
  const body = raw.slice(split + 4);
  const quoted = header('Content-Transfer-Encoding') === 'quoted-printable';
  return {
    to: header('To'),
    subject,
    body: quoted ? unquote(body.replace(/=\r\n/g, '')) : body,
  };
}

/** Wait for something the API does by itself, in its own time. */
async function eventually(what, ms = 15_000) {
  const until = Date.now() + ms;
  for (;;) {
    const found = await what();
    if (found || Date.now() > until) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function waitFor(url, label, ms = 60_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const res = await fetch(url, { redirect: 'manual' });
      if (res.status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${label} did not come up at ${url}`);
}

async function recreateDatabase() {
  const admin = new URL(databaseUrl);
  admin.pathname = '/postgres';
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(
      'select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()',
      [dbName],
    );
    await client.query(`drop database if exists "${dbName}"`);
    await client.query(`create database "${dbName}"`);
  } finally {
    await client.end();
  }
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    const { rows } = await db.query("select current_setting('server_version_num')::int as v");
    if (rows[0].v < 180000) {
      // PostgreSQL 18 has uuidv7(); an older local server gets an equivalent for the smoke run.
      await db.query(`create or replace function uuidv7() returns uuid language sql volatile as $$
        select encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid()) placing
          substring(int8send((extract(epoch from clock_timestamp()) * 1000)::bigint) from 3) from 1 for 6), 52, 1), 53, 1), 'hex')::uuid $$`);
    }
  } finally {
    await db.end();
  }
}

async function pgExec(sql) {
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    await db.query(sql);
  } finally {
    await db.end();
  }
}

async function api(method, p, { token, body, headers } = {}) {
  const res = await fetch(`${API}/api/v1${p}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

/** A person's browser: a cookie jar that follows what the web server sets. */
function browser(initial) {
  const jar = new Map(Object.entries(initial));
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const absorb = (res) => {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
  };
  return {
    jar,
    async get(p) {
      const res = await fetch(`${WEB}${p}`, {
        redirect: 'manual',
        headers: { cookie: cookieHeader() },
      });
      absorb(res);
      return {
        status: res.status,
        location: res.headers.get('location'),
        text: await res.text(),
        res,
      };
    },
    async bff(method, p, body, headers = {}) {
      const res = await fetch(`${WEB}/bff${p}`, {
        method,
        headers: {
          cookie: cookieHeader(),
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      absorb(res);
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : undefined };
    },
  };
}

const sessionFor = async (creds) => {
  const r = await api('POST', '/auth/login', { body: creds });
  if (r.status !== 200) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};

async function main() {
  process.stdout.write(`Smoke test against ${dbName}\n`);
  await recreateDatabase();
  const mail = await mailServer();
  const mailTo = (email, subject) =>
    mail.messages.filter((m) => m.to === email && m.subject.startsWith(subject));
  const apiEnv = {
    DATABASE_URL: databaseUrl,
    JWT_SECRET: randomBytes(32).toString('hex'),
    PORT: String(API_PORT),
    NODE_ENV: 'production',
    LOG_LEVEL: 'warn',
    SMTP_URL: mail.url,
    MAIL_FROM: 'Smoke Library <library@smoke.test>',
    WEB_URL: WEB,
    // Look often, and at any hour, so the run does not wait for a morning.
    OUTBOX_POLL_MS: '200',
    REMINDER_POLL_MS: '200',
    REMINDER_FROM_HOUR: '0',
  };
  run('apps/api/dist/db/migrate.js', [], apiEnv);
  run('apps/api/dist/bootstrap-admin.js', [], {
    ...apiEnv,
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
  });
  start('api', 'apps/api/dist/main.js', [], apiEnv);
  await waitFor(`${API}/health/ready`, 'API');
  const nextBin = path.join(root, 'apps/web/node_modules/next/dist/bin/next');
  start(
    'web',
    nextBin,
    ['start', '--port', String(WEB_PORT), '--hostname', '127.0.0.1'],
    { API_URL: API, NODE_ENV: 'production', SITE_URL: WEB },
    path.join(root, 'apps/web'),
  );
  await waitFor(`${WEB}/login`, 'web app');

  // --- the public catalogue and the locked desk
  const guest = browser({});
  const home = await guest.get('/');
  check(
    'the public catalogue renders',
    home.status === 200 && home.text.includes('Library catalogue'),
  );
  const desk0 = await guest.get('/desk');
  check(
    'the desk redirects to sign-in and remembers the way back',
    desk0.status === 307 && desk0.location?.includes('/login?next=%2Fdesk'),
    `${desk0.status} ${desk0.location}`,
  );
  const guestRead = await guest.bff('GET', '/books');
  check('a guest may read books through the API door', guestRead.status === 200);
  const guestMembers = await guest.bff('GET', '/members');
  check('a guest may not read members through the API door', guestMembers.status === 401);

  // --- the administrator sets up the library; only the refresh cookie survives
  const adminSession = await sessionFor(ADMIN);
  const a = browser({ lc_refresh: adminSession.refreshToken });
  const deskHome = await a.get('/desk');
  check(
    'an expired access token is renewed by the proxy',
    deskHome.status === 200 && a.jar.has('lc_access') && deskHome.text.includes('Overview'),
    `${deskHome.status}`,
  );
  const genre = await a.bff('POST', '/genres', { name: 'Fiction' });
  check('create a genre', genre.status === 201, JSON.stringify(genre.json));
  const book = await a.bff('POST', '/books', {
    title: 'The <i>Smoke</i> Test',
    authors: ['Ada Author', 'Bo Writer'],
    isbn: '9780306406157',
    publishedYear: 2020,
    genreId: genre.json?.id,
    description: 'A book written for the smoke test.',
    copies: 1,
  });
  check('add a book with one copy', book.status === 201, JSON.stringify(book.json));
  const copies = await a.bff('GET', `/books/${book.json?.id}/copies`);
  const barcode = copies.json?.[0]?.barcode;
  check('the copy has a barcode', typeof barcode === 'string', JSON.stringify(copies.json));
  const alice = await a.bff('POST', '/members', {
    name: 'Alice Reader',
    email: 'alice@smoke.test',
  });
  const bob = await a.bff('POST', '/members', { name: 'Bob Reader', email: 'bob@smoke.test' });
  check('register two members', alice.status === 201 && bob.status === 201);
  for (const p of [
    '/desk/circulation',
    '/desk/loans',
    '/desk/holds',
    '/desk/notices',
    '/desk/delivery',
    '/desk/fines',
    '/desk/members',
    '/desk/books',
    '/desk/genres',
    '/desk/staff',
    `/desk/books/${book.json?.id}`,
    `/desk/members/${alice.json?.id}`,
  ]) {
    const r = await a.get(p);
    check(`desk page ${p} renders`, r.status === 200, `${r.status}`);
  }

  // --- the public catalogue shows it, and search engines are told the right things
  const list = await guest.get('/');
  check('the book appears in the public catalogue', list.text.includes('Smoke'));
  const page = await guest.get(`/books/${book.json?.id}`);
  check(
    'the book page shows availability',
    page.status === 200 && page.text.includes('on the shelf'),
  );
  check(
    'the book page carries Book structured data',
    page.text.includes('"@type":"Book"') && page.text.includes('9780306406157'),
  );
  check('book text is escaped, never injected as markup', !page.text.includes('<i>Smoke</i>'));
  const search = await guest.get('/?q=Smoke');
  check('search finds the book', search.text.includes('Smoke'));
  const missing = await guest.get('/books/00000000-0000-4000-8000-000000000000');
  check('an unknown book is a 404', missing.status === 404, `${missing.status}`);
  const sitemap = await guest.get('/sitemap.xml');
  check('the sitemap lists the book', sitemap.text.includes(`/books/${book.json?.id}`));
  const robots = await guest.get('/robots.txt');
  check('robots.txt keeps the desk out of search', robots.text.includes('Disallow: /desk'));

  // --- one desk day: lend, queue, return, pick up
  const lent = await a.bff(
    'POST',
    '/loans',
    { memberId: alice.json?.id, barcode },
    { 'idempotency-key': 'smoke-loan-1' },
  );
  const again = await a.bff(
    'POST',
    '/loans',
    { memberId: alice.json?.id, barcode },
    { 'idempotency-key': 'smoke-loan-1' },
  );
  check(
    'lend the copy by its scanned barcode',
    lent.status === 201 && lent.json?.barcode === barcode,
    JSON.stringify(lent.json),
  );
  check('the same idempotency key replays the same loan', again.json?.id === lent.json?.id);
  const onLoan = await guest.get(`/books/${book.json?.id}`);
  check('the public page now says all copies are out', onLoan.text.includes('out'));
  const byBarcode = await a.bff('GET', `/loans?barcode=${barcode}&status=open`);
  check(
    'the desk finds the open loan by barcode',
    byBarcode.json?.items?.[0]?.id === lent.json?.id,
  );

  const hold = await a.bff('POST', '/holds', { memberId: bob.json?.id, bookId: book.json?.id });
  check(
    'a second member joins the queue',
    hold.status === 201 && hold.json?.queuePosition === 1,
    JSON.stringify(hold.json),
  );
  const early = await a.bff('POST', '/loans', { memberId: bob.json?.id, barcode });
  check('a copy that is out cannot be lent again', early.status === 409, `${early.status}`);

  const back = await a.bff('POST', `/loans/${lent.json?.id}/return`, {});
  check(
    'the first member returns the book',
    back.status === 200 && back.json?.loan?.returnedAt,
    JSON.stringify(back.json),
  );
  const ready = await a.bff('GET', `/holds/${hold.json?.id}`);
  check(
    'the returned copy is set aside for the second member',
    ready.json?.status === 'ready' && ready.json?.barcode === barcode,
  );
  const readyMail = await eventually(() => mailTo('bob@smoke.test', 'Ready to pick up')[0]);
  check(
    'and that member is e-mailed until when it is kept',
    readyMail?.body.includes('We keep it for you until'),
    JSON.stringify(mail.messages),
  );
  const stranger = await a.bff('POST', '/members', { name: 'Cy Stranger', email: 'cy@smoke.test' });
  const stolen = await a.bff('POST', '/loans', { memberId: stranger.json?.id, barcode });
  check(
    'another member cannot take the held copy',
    stolen.status === 409 && stolen.json?.code === 'copy-held',
    JSON.stringify(stolen.json),
  );
  const holdsPage = await a.get('/desk/holds');
  check('the holds page shows the ready hold', holdsPage.text.includes('Bob Reader'));
  const pickup = await a.bff('POST', '/loans', { memberId: bob.json?.id, bookId: book.json?.id });
  check(
    'the holder takes it',
    pickup.status === 201 && pickup.json?.barcode === barcode,
    JSON.stringify(pickup.json),
  );
  const closed = await a.bff('GET', `/holds/${hold.json?.id}`);
  check('the hold is fulfilled', closed.json?.status === 'fulfilled');

  // --- a fine: the book comes back late
  await pgExec(
    `update loans set borrowed_at = now() - interval '20 days', due_at = now() - interval '3 days' + interval '1 hour' where id = '${pickup.json?.id}'`,
  );
  const late = await a.bff('POST', `/loans/${pickup.json?.id}/return`, {});
  check(
    'a late return charges a fine',
    late.json?.fine?.amountMinor === 3 * 200,
    JSON.stringify(late.json),
  );
  const finesPage = await a.get('/desk/fines');
  check(
    'the fines page lists it',
    finesPage.text.includes('Bob Reader') || finesPage.text.includes('6.00'),
  );
  const paid = await a.bff('POST', `/fines/${late.json?.fine?.id}/pay`, {});
  check(
    'the fine is paid',
    paid.status === 200 && paid.json?.status === 'paid',
    JSON.stringify(paid.json),
  );

  // --- reminders: by e-mail, or at the desk for a member without an address
  const extra = await a.bff('POST', `/books/${book.json?.id}/copies`, { count: 1 });
  const dee = await a.bff('POST', '/members', { name: 'Dee Paper', phone: '0911 000000' });
  check('register a member without an e-mail address', dee.status === 201 && !dee.json?.email);
  const lendDue = async (memberId, due) => {
    const loan = await a.bff('POST', '/loans', { memberId, bookId: book.json?.id });
    await pgExec(
      `update loans set borrowed_at = now() - interval '10 days', due_at = ${due} where id = '${loan.json?.id}'`,
    );
    return loan;
  };
  const soon = await lendDue(alice.json?.id, "now() + interval '1 day'");
  await lendDue(dee.json?.id, 'now()');
  check('two loans are about to fall due', extra.status === 201 && soon.status === 201);
  const reminder = await eventually(() => mailTo('alice@smoke.test', 'Due soon')[0]);
  check('a reminder goes out before the due date', reminder?.body.includes('is due back on'));
  const toTell = await eventually(async () => {
    const list = await a.bff('GET', `/notices?status=to_tell&memberId=${dee.json?.id}`);
    return list.json?.items?.[0];
  });
  check(
    'the member without an address is on the desk list',
    toTell?.kind === 'due_today' && toTell?.deskReason === 'no_email',
    JSON.stringify(toTell),
  );
  const deskList = await a.get('/desk');
  check(
    'the desk overview says whom to tell',
    deskList.text.includes('To tell in person') && deskList.text.includes('Dee Paper'),
  );
  const told = await a.bff('POST', `/notices/${toTell?.id}/told`, {});
  check('the desk records that they were told', told.json?.status === 'told');

  const link = /(\/reminders\?token=(\S+))/.exec(reminder?.body ?? '');
  const choicePage = await guest.get(link?.[1] ?? '/missing');
  check(
    'the link in the reminder opens without signing in',
    choicePage.status === 200 && choicePage.text.includes('Turn them off'),
    `${choicePage.status}`,
  );
  const still = await a.bff('GET', `/members/${alice.json?.id}`);
  check('opening it changes nothing', still.json?.remindBeforeDue === true);
  // Press the page's own button the way a browser without scripts does: send the form with its hidden fields.
  const form = new FormData();
  const entity = { '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#x27;': "'" };
  const plain = (text) => text.replace(/&(quot|amp|lt|gt|#x27);/g, (found) => entity[found]);
  const choiceForm =
    /<form[\s\S]*?Turn them off/.exec(choicePage.text.split('<main')[1] ?? '')?.[0] ?? '';
  for (const [tag] of choiceForm.matchAll(/<input[^>]*>/g)) {
    const value = (name) => plain(new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? '');
    form.set(value('name'), value('value'));
  }
  form.set('remind', 'off');
  const pressed = await fetch(`${WEB}${link?.[1]}`, { method: 'POST', body: form });
  const answer = await pressed.text();
  const after = await a.bff('GET', `/members/${alice.json?.id}`);
  check(
    'the button on it turns that reminder off',
    answer.includes('Reminders before the due date are off') &&
      after.json?.remindBeforeDue === false,
    `${pressed.status} ${after.json?.remindBeforeDue} ${[...form.keys()]}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 1500)); // several more looks at the same loans
  check(
    'and nobody gets the same message twice',
    mailTo('alice@smoke.test', 'Due soon').length === 1 &&
      mailTo('bob@smoke.test', 'Ready to pick up').length === 1,
    JSON.stringify(mail.messages.map((m) => [m.to, m.subject])),
  );

  // --- a librarian is not an administrator
  await a.bff('POST', '/staff', {
    ...LIBRARIAN,
    firstName: 'Lee',
    lastName: 'Brarian',
    role: 'librarian',
  });
  const libSession = await sessionFor(LIBRARIAN);
  const l = browser({ lc_refresh: libSession.refreshToken });
  const lDesk = await l.get('/desk');
  check('a librarian reaches the desk', lDesk.status === 200);
  const lStaff = await l.get('/desk/staff');
  check(
    'a librarian is sent away from staff administration',
    lStaff.status === 307,
    `${lStaff.status}`,
  );
  const lDelivery = await l.bff('GET', '/outbox-events');
  check('the API refuses a librarian the delivery list', lDelivery.status === 403);
  const lCreate = await l.bff('POST', '/staff', {
    ...LIBRARIAN,
    email: 'x@smoke.test',
    firstName: 'X',
    lastName: 'Y',
    role: 'admin',
  });
  check('the API refuses a librarian creating staff', lCreate.status === 403, `${lCreate.status}`);
  const lWaive = await l.bff('POST', `/fines/${late.json?.fine?.id}/waive`, { reason: 'because' });
  check('the API refuses a librarian waiving a fine', lWaive.status === 403, `${lWaive.status}`);
}

try {
  await main();
} catch (e) {
  failures += 1;
  process.stdout.write(`\nSmoke test crashed: ${e.stack ?? e}\n`);
} finally {
  for (const c of children) c.kill();
  process.stdout.write(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed\n`);
  process.exit(failures ? 1 : 0);
}
