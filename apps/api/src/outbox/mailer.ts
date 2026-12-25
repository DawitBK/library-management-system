import nodemailer, { type Transporter } from 'nodemailer';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** The same for every try of one event, so a mail system can recognise a copy. */
  messageId: string;
}

/**
 * Thrown by a mailer that is certain the message was not accepted (refused, or never handed over).
 * Only then is it safe to try again. Any other error means the outcome is unknown.
 */
export class MailRefusedError extends Error {
  override name = 'MailRefusedError';
}

export interface Mailer {
  /** False when there is no mail server: nothing is sent and the desk tells members instead. */
  readonly configured: boolean;
  send(message: MailMessage): Promise<void>;
}

export const MAILER = 'LIBRARY_MAILER';

/** Used when no mail server is configured. */
export class NoMailer implements Mailer {
  readonly configured = false;

  async send(): Promise<void> {
    throw new MailRefusedError('No mail server is configured (SMTP_URL)');
  }
}

/** Failures that can only happen before the message itself is handed over. */
const BEFORE_THE_MESSAGE = new Set(['EDNS', 'EAUTH', 'ETLS', 'EENVELOPE']);
const NO_CONNECTION = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/** Certain: the server answered no, or there never was a connection to hand the message over on. */
function wasRefused(error: unknown): boolean {
  const e = error as {
    code?: string;
    originalCode?: string;
    responseCode?: number;
    timeoutType?: string;
  };
  return (
    (e.responseCode ?? 0) >= 400 ||
    BEFORE_THE_MESSAGE.has(e.code ?? '') ||
    NO_CONNECTION.has(e.originalCode ?? e.code ?? '') ||
    e.timeoutType === 'CONNECT_TIMEOUT' ||
    e.timeoutType === 'GREETING_TIMEOUT'
  );
}

/** Delivery through an SMTP server, for example `smtps://user:password@mail.example.com:465`. */
export class SmtpMailer implements Mailer {
  readonly configured = true;
  private readonly transport: Transporter;

  constructor(
    url: string,
    private readonly from: string,
  ) {
    // Far below the dispatcher's lease, so a slow server cannot outlast the claim on an event.
    const timeouts = { connectionTimeout: 20_000, greetingTimeout: 20_000, socketTimeout: 60_000 };
    this.transport = nodemailer.createTransport({ url, ...timeouts });
  }

  async send(message: MailMessage): Promise<void> {
    try {
      await this.transport.sendMail({
        from: this.from,
        // An address object: the text is never read as a list of several addresses.
        to: { name: '', address: message.to },
        subject: message.subject,
        text: message.text,
        messageId: message.messageId,
      });
    } catch (error) {
      if (wasRefused(error)) throw new MailRefusedError((error as Error).message, { cause: error });
      throw error;
    }
  }
}
