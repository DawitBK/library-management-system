import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgSequence,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** Staff roles. Members of the library do not sign in; they are records, not accounts. */
export const ROLES = ['librarian', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const COPY_STATUSES = ['available', 'held', 'on_loan', 'lost', 'withdrawn'] as const;
export const HOLD_STATUSES = ['waiting', 'ready', 'fulfilled', 'cancelled', 'expired'] as const;
export const MEMBER_STATUSES = ['active', 'suspended'] as const;
export const NOTICE_KINDS = ['due_soon', 'due_today', 'overdue', 'hold_ready'] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];
/** Why a member has to be told in person instead of by e-mail. */
export const DESK_REASONS = ['no_email', 'suspended', 'no_mail_server'] as const;
export type DeskReason = (typeof DESK_REASONS)[number];
export const OUTBOX_STATUSES = [
  'pending',
  'sending',
  'sent',
  'skipped',
  'uncertain',
  'failed',
  'dismissed',
] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
const deletedAt = () => timestamp('deleted_at', { withTimezone: true });
/** Optimistic concurrency token: bumped by every update. */
const version = () => integer('version').notNull().default(1);

export const users = pgTable(
  'users',
  {
    id: id(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    role: text('role', { enum: ROLES }).notNull().default('librarian'),
    /** A disabled account cannot sign in and its refresh tokens are revoked. */
    active: boolean('active').notNull().default(true),
    /** The identity provider's id for this person ("sub"), bound at the first single sign-on; it is how a sign-out at the provider finds the account. */
    ssoSubject: text('sso_subject'),
    /** The platform administrator's account: in no staff list and out of reach of every other user (answers like an id that was never there). */
    platformAdmin: boolean('platform_admin').notNull().default(false),
    version: version(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
  },
  (t) => [
    check('users_role_valid', sql`${t.role} in ('librarian', 'admin')`),
    check('users_email_lowercase', sql`${t.email} = lower(${t.email})`),
    uniqueIndex('users_email_live_uq')
      .on(t.email)
      .where(sql`${t.deletedAt} is null`),
    uniqueIndex('users_sso_subject_uq')
      .on(t.ssoSubject)
      .where(sql`${t.ssoSubject} is not null`),
  ],
);

/** One row per issued refresh token; only the SHA-256 of the token is stored. */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /** All tokens descended from one login share a family; reuse of a spent token revokes it. */
    familyId: uuid('family_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('refresh_tokens_hash_uq').on(t.tokenHash),
    index('refresh_tokens_family_idx').on(t.familyId),
    index('refresh_tokens_user_idx').on(t.userId),
  ],
);

export const genres = pgTable(
  'genres',
  {
    id: id(),
    name: text('name').notNull(),
    version: version(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
  },
  (t) => [
    check('genres_name_not_blank', sql`length(btrim(${t.name})) > 0`),
    uniqueIndex('genres_name_live_uq')
      .on(sql`lower(${t.name})`)
      .where(sql`${t.deletedAt} is null`),
  ],
);

export const books = pgTable(
  'books',
  {
    id: id(),
    isbn: text('isbn'),
    title: text('title').notNull(),
    authors: text('authors').array().notNull(),
    publishedYear: integer('published_year'),
    genreId: uuid('genre_id')
      .notNull()
      .references(() => genres.id),
    description: text('description'),
    version: version(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
  },
  (t) => [
    check('books_title_not_blank', sql`length(btrim(${t.title})) > 0`),
    check('books_has_author', sql`cardinality(${t.authors}) >= 1`),
    check(
      'books_year_plausible',
      sql`${t.publishedYear} is null or ${t.publishedYear} between 1000 and 2100`,
    ),
    uniqueIndex('books_isbn_live_uq')
      .on(t.isbn)
      .where(sql`${t.deletedAt} is null and ${t.isbn} is not null`),
    index('books_genre_idx').on(t.genreId),
    index('books_title_idx').on(sql`lower(${t.title})`),
  ],
);

export const barcodeSeq = pgSequence('copy_barcode_seq', { startWith: 100000 });

/** A physical copy of a book. Circulation works on copies; `books` is the catalogue record. */
export const bookCopies = pgTable(
  'book_copies',
  {
    id: id(),
    bookId: uuid('book_id')
      .notNull()
      .references(() => books.id),
    barcode: text('barcode').notNull(),
    status: text('status', { enum: COPY_STATUSES }).notNull().default('available'),
    version: version(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'book_copies_status_valid',
      sql`${t.status} in ('available', 'held', 'on_loan', 'lost', 'withdrawn')`,
    ),
    uniqueIndex('book_copies_barcode_uq').on(t.barcode),
    index('book_copies_book_status_idx').on(t.bookId, t.status),
  ],
);

export const memberNumberSeq = pgSequence('member_number_seq', { startWith: 1000 });

export const members = pgTable(
  'members',
  {
    id: id(),
    cardNumber: text('card_number').notNull(),
    name: text('name').notNull(),
    /** Optional: a member without one is told about due dates at the desk. */
    email: text('email'),
    phone: text('phone'),
    status: text('status', { enum: MEMBER_STATUSES }).notNull().default('active'),
    /** The reminder before the due date is the member's choice; the later ones are not. */
    remindBeforeDue: boolean('remind_before_due').notNull().default(true),
    version: version(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
  },
  (t) => [
    check('members_status_valid', sql`${t.status} in ('active', 'suspended')`),
    check('members_email_lowercase', sql`${t.email} = lower(${t.email})`),
    check('members_name_not_blank', sql`length(btrim(${t.name})) > 0`),
    uniqueIndex('members_card_uq').on(t.cardNumber),
    uniqueIndex('members_email_live_uq')
      .on(t.email)
      .where(sql`${t.deletedAt} is null`),
  ],
);

export const loans = pgTable(
  'loans',
  {
    id: id(),
    copyId: uuid('copy_id')
      .notNull()
      .references(() => bookCopies.id),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    borrowedAt: timestamp('borrowed_at', { withTimezone: true }).notNull().defaultNow(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    returnedAt: timestamp('returned_at', { withTimezone: true }),
    renewals: integer('renewals').notNull().default(0),
    issuedBy: uuid('issued_by')
      .notNull()
      .references(() => users.id),
    version: version(),
  },
  (t) => [
    check('loans_renewals_non_negative', sql`${t.renewals} >= 0`),
    check('loans_due_after_borrow', sql`${t.dueAt} > ${t.borrowedAt}`),
    // The database refuses a second open loan on one copy, whatever the application does.
    uniqueIndex('loans_one_open_per_copy')
      .on(t.copyId)
      .where(sql`${t.returnedAt} is null`),
    index('loans_member_idx').on(t.memberId, t.borrowedAt),
    index('loans_open_due_idx')
      .on(t.dueAt)
      .where(sql`${t.returnedAt} is null`),
  ],
);

/** A fine is charged once per loan, in minor units, when an overdue book comes back. */
export const fines = pgTable(
  'fines',
  {
    id: id(),
    loanId: uuid('loan_id')
      .notNull()
      .references(() => loans.id),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    waivedAt: timestamp('waived_at', { withTimezone: true }),
    waivedBy: uuid('waived_by').references(() => users.id),
    waiveReason: text('waive_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    check('fines_amount_positive', sql`${t.amountMinor} > 0`),
    check('fines_settled_once', sql`not (${t.paidAt} is not null and ${t.waivedAt} is not null)`),
    uniqueIndex('fines_one_per_loan').on(t.loanId),
    index('fines_member_open_idx')
      .on(t.memberId)
      .where(sql`${t.paidAt} is null and ${t.waivedAt} is null`),
  ],
);

/**
 * A member's place in the queue for a book whose copies are all out. When a copy comes back the
 * oldest waiting hold becomes `ready` and the copy is `held` for that member until `expires_at`.
 */
export const holds = pgTable(
  'holds',
  {
    id: id(),
    bookId: uuid('book_id')
      .notNull()
      .references(() => books.id),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    status: text('status', { enum: HOLD_STATUSES }).notNull().default('waiting'),
    placedAt: timestamp('placed_at', { withTimezone: true }).notNull().defaultNow(),
    /** The copy set aside for the member; set while the hold is `ready` and kept once `fulfilled`. */
    copyId: uuid('copy_id').references(() => bookCopies.id),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    fulfilledLoanId: uuid('fulfilled_loan_id').references(() => loans.id),
    placedBy: uuid('placed_by')
      .notNull()
      .references(() => users.id),
    version: version(),
  },
  (t) => [
    check(
      'holds_status_valid',
      sql`${t.status} in ('waiting', 'ready', 'fulfilled', 'cancelled', 'expired')`,
    ),
    // The state names what must be present, so a half-updated hold cannot be stored.
    check(
      'holds_ready_shape',
      sql`${t.status} <> 'ready' or (${t.copyId} is not null and ${t.expiresAt} is not null and ${t.closedAt} is null)`,
    ),
    check(
      'holds_waiting_shape',
      sql`${t.status} <> 'waiting' or (${t.copyId} is null and ${t.readyAt} is null and ${t.closedAt} is null)`,
    ),
    check(
      'holds_closed_shape',
      sql`${t.status} in ('waiting', 'ready') or ${t.closedAt} is not null`,
    ),
    // One live hold per member and book, and one ready hold per copy, whatever the application does.
    uniqueIndex('holds_one_live_per_member_book')
      .on(t.memberId, t.bookId)
      .where(sql`${t.status} in ('waiting', 'ready')`),
    uniqueIndex('holds_one_ready_per_copy')
      .on(t.copyId)
      .where(sql`${t.status} = 'ready'`),
    index('holds_queue_idx')
      .on(t.bookId, t.placedAt)
      .where(sql`${t.status} = 'waiting'`),
    index('holds_member_idx').on(t.memberId, t.placedAt),
  ],
);

/**
 * Something a member is told: a loan that is due or late, or a reserved book that is waiting. The row
 * is written once and says what was sent, where to and when; how the sending went is on its outbox event.
 */
export const memberNotices = pgTable(
  'member_notices',
  {
    id: id(),
    kind: text('kind', { enum: NOTICE_KINDS }).notNull(),
    /** Which overdue reminder this is: 1 for the first, 2 for the second. Always 1 for the other kinds. */
    step: integer('step').notNull().default(1),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    loanId: uuid('loan_id').references(() => loans.id),
    /** The due date the reminder is about, as a calendar day in the library's time zone. */
    dueOn: date('due_on', { mode: 'string' }),
    holdId: uuid('hold_id').references(() => holds.id),
    /** When the copy that was set aside is released again. */
    releaseAt: timestamp('release_at', { withTimezone: true }),
    /** Set when nothing is e-mailed and the desk tells the member. */
    deskReason: text('desk_reason', { enum: DESK_REASONS }),
    /** The message as it was written, and the address it was given to the mail server for. */
    subject: text('subject'),
    body: text('body'),
    sentTo: text('sent_to'),
    /** Someone at the desk told the member. */
    toldAt: timestamp('told_at', { withTimezone: true }),
    toldBy: uuid('told_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      'member_notices_kind_valid',
      sql`${t.kind} in ('due_soon', 'due_today', 'overdue', 'hold_ready')`,
    ),
    check(
      'member_notices_desk_reason_valid',
      sql`${t.deskReason} in ('no_email', 'suspended', 'no_mail_server')`,
    ),
    check(
      'member_notices_step_valid',
      sql`${t.step} = 1 or (${t.kind} = 'overdue' and ${t.step} > 1)`,
    ),
    check(
      'member_notices_subject_shape',
      sql`case when ${t.kind} = 'hold_ready'
        then ${t.holdId} is not null and ${t.releaseAt} is not null and ${t.loanId} is null and ${t.dueOn} is null
        else ${t.loanId} is not null and ${t.dueOn} is not null and ${t.holdId} is null and ${t.releaseAt} is null end`,
    ),
    check('member_notices_told_shape', sql`(${t.toldAt} is null) = (${t.toldBy} is null)`),
    // One reminder of each kind per loan and due date, whatever the application does.
    uniqueIndex('member_notices_one_per_due_date')
      .on(t.loanId, t.dueOn, t.kind, t.step)
      .where(sql`${t.loanId} is not null`),
    uniqueIndex('member_notices_one_per_pickup')
      .on(t.holdId, t.releaseAt)
      .where(sql`${t.holdId} is not null`),
    index('member_notices_member_idx').on(t.memberId, t.createdAt),
    index('member_notices_desk_idx')
      .on(t.createdAt)
      .where(sql`${t.deskReason} is not null and ${t.toldAt} is null`),
  ],
);

/** Append-only: a trigger (migration 0001) rejects UPDATE and DELETE. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    before: jsonb('before'),
    after: jsonb('after'),
    requestId: text('request_id'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_entity_idx').on(t.entityType, t.entityId)],
);

/** Stored response for a POST that carried an `Idempotency-Key`. */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    userId: uuid('user_id').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

/** Transactional outbox: a row is written in the same transaction as the change it announces. */
export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    topic: text('topic').notNull(),
    payload: jsonb('payload').notNull(),
    /** The notice this event sends; an event without one is only a record of what happened. */
    noticeId: uuid('notice_id').references(() => memberNotices.id),
    /**
     * pending: waiting for its (next) try. sending: a dispatcher holds it. sent and skipped are final.
     * failed (every try was refused) and uncertain (it may have gone out) wait for an administrator,
     * who sends it again or closes it (dismissed).
     */
    status: text('status', { enum: OUTBOX_STATUSES }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    /** Changes with every claim, so a dispatcher that was too slow cannot overwrite a newer result. */
    lockToken: uuid('lock_token'),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    /** Set just before the mail server gets the message: from here on nobody can say it was not sent. */
    handedOverAt: timestamp('handed_over_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: createdAt(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    check(
      'outbox_status_valid',
      sql`${t.status} in ('pending', 'sending', 'sent', 'skipped', 'uncertain', 'failed', 'dismissed')`,
    ),
    uniqueIndex('outbox_one_per_notice')
      .on(t.noticeId)
      .where(sql`${t.noticeId} is not null`),
    index('outbox_due_idx')
      .on(t.status, t.nextAttemptAt)
      .where(sql`${t.processedAt} is null`),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type GenreRow = typeof genres.$inferSelect;
export type BookRow = typeof books.$inferSelect;
export type CopyRow = typeof bookCopies.$inferSelect;
export type MemberRow = typeof members.$inferSelect;
export type LoanRow = typeof loans.$inferSelect;
export type FineRow = typeof fines.$inferSelect;
export type HoldRow = typeof holds.$inferSelect;
export type NoticeRow = typeof memberNotices.$inferSelect;
export type OutboxEventRow = typeof outboxEvents.$inferSelect;
