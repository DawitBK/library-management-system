/** Runs the built API on a database for as long as a check needs it. */
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackupError } from './postgres.mjs';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/** The API with a key of its own, no mail server and no background work, so a copy never writes to a member. */
export async function withApi(databaseUrl, use) {
  const port = await freePort();
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(OIDC_|SMTP_|REHEARSAL_)/.test(name)) delete env[name];
  const child = spawn(process.execPath, [path.join(root, 'apps/api/dist/main.js')], {
    env: {
      ...env,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: randomBytes(32).toString('hex'),
      PORT: String(port),
      NODE_ENV: 'production',
      LOG_LEVEL: 'warn',
      OUTBOX_POLL_MS: '0',
      REMINDER_POLL_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const gone = new Promise((resolve) => child.once('close', resolve));
  child.on('error', (error) => (log += error.message));
  const api = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i += 1) {
      if ((await fetch(`${api}/health/ready`).catch(() => null))?.ok) break;
      if (child.exitCode !== null || i === 120) {
        throw new BackupError(`The API did not start on the copy:\n${log.slice(-2000)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return await use(`${api}/api/v1`);
  } finally {
    child.kill();
    await gone;
  }
}
