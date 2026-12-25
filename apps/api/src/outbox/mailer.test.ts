import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { MailRefusedError, SmtpMailer } from './mailer.js';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

type Reply = (line: string, socket: Socket) => string | null;

/** A mail server just real enough to accept, refuse or hang up at any point of the conversation. */
async function mailServer(reply: Reply): Promise<{ url: string; received: string[] }> {
  const received: string[] = [];
  const server = createServer((socket) => {
    let inMessage = false;
    let buffer = '';
    socket.on('error', () => {});
    socket.write('220 test\r\n');
    socket.on('data', (data) => {
      buffer += data.toString('utf8');
      for (;;) {
        const end = buffer.indexOf(inMessage ? '\r\n.\r\n' : '\r\n');
        if (end < 0) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + (inMessage ? 5 : 2));
        const said = inMessage ? 'MESSAGE' : text;
        if (inMessage) received.push(text);
        inMessage = false;
        const answer = reply(said, socket);
        if (answer === null) return socket.destroy();
        if (said === 'DATA' && answer.startsWith('354')) inMessage = true;
        socket.write(`${answer}\r\n`);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `smtp://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

const accept: Reply = (line) => (line === 'DATA' ? '354 go on' : '250 ok');
const message = {
  to: 'alice@member.test',
  subject: 'Due today: "ኦሮማይ"',
  text: 'Hello Alice,\n\nBack today.',
  messageId: '<notice-1@library.test>',
};
const outcome = (url: string) =>
  new SmtpMailer(url, 'City Library <library@example.test>').send(message).then(
    () => 'sent',
    (error: unknown) => (error instanceof MailRefusedError ? 'refused' : 'unknown'),
  );

describe('SmtpMailer', () => {
  it('delivers a message with its sender, recipient and id', async () => {
    const { url, received } = await mailServer(accept);
    expect(await outcome(url)).toBe('sent');
    expect(received).toHaveLength(1);
    expect(received[0]).toContain('From: City Library <library@example.test>');
    expect(received[0]).toContain('To: alice@member.test');
    expect(received[0]).toContain('Message-ID: <notice-1@library.test>');
  });

  it.each([
    ['the address is refused', 'RCPT', '550 no such user'],
    ['the message is refused', 'MESSAGE', '554 not here'],
    ['the server asks to try later', 'MAIL', '451 busy'],
  ])('knows nothing was accepted when %s', async (_what, at, answer) => {
    const { url } = await mailServer((line, s) => (line.startsWith(at) ? answer : accept(line, s)));
    expect(await outcome(url)).toBe('refused');
  });

  it('knows nothing was accepted when there is no server', async () => {
    const { url } = await mailServer(accept);
    await new Promise((resolve) => servers.pop()!.close(resolve));
    expect(await outcome(url)).toBe('refused');
  });

  it('does not claim to know when the line drops after the message was handed over', async () => {
    const { url } = await mailServer((line, s) => (line === 'MESSAGE' ? null : accept(line, s)));
    expect(await outcome(url)).toBe('unknown');
  });
});
