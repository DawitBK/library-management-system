/** Response shapes the web app reads. The API's OpenAPI document is the source of truth. */
export type Role = 'librarian' | 'admin';

export interface Page<T> {
  items: T[];
  page: { limit: number; offset: number; total: number };
}

export interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: Role;
  active: boolean;
  version: number;
  createdAt: string;
}

export interface Genre {
  id: string;
  name: string;
  version: number;
}

export interface Book {
  id: string;
  isbn: string | null;
  title: string;
  authors: string[];
  publishedYear: number | null;
  genreId: string;
  genreName: string;
  description: string | null;
  totalCopies: number;
  availableCopies: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type CopyStatus = 'available' | 'held' | 'on_loan' | 'lost' | 'withdrawn';
export interface Copy {
  id: string;
  bookId: string;
  barcode: string;
  status: CopyStatus;
  version: number;
}

export interface Member {
  id: string;
  cardNumber: string;
  name: string;
  email: string | null;
  phone: string | null;
  status: 'active' | 'suspended';
  remindBeforeDue: boolean;
  version: number;
  createdAt: string;
}
export interface MemberDetail extends Member {
  openLoans: number;
  unpaidFinesMinor: number;
}

export interface Loan {
  id: string;
  memberId: string;
  memberName: string;
  copyId: string;
  barcode: string;
  bookId: string;
  bookTitle: string;
  borrowedAt: string;
  dueAt: string;
  returnedAt: string | null;
  renewals: number;
  overdue: boolean;
  daysOverdue: number;
}

export interface Fine {
  id: string;
  loanId: string;
  memberId: string;
  amountMinor: number;
  status: 'unpaid' | 'paid' | 'waived';
  waiveReason: string | null;
  createdAt: string;
}

export type HoldStatus = 'waiting' | 'ready' | 'fulfilled' | 'cancelled' | 'expired';
export interface Hold {
  id: string;
  bookId: string;
  bookTitle: string;
  memberId: string;
  memberName: string;
  status: HoldStatus;
  placedAt: string;
  queuePosition: number | null;
  barcode: string | null;
  readyAt: string | null;
  expiresAt: string | null;
  closedAt: string | null;
  fulfilledLoanId: string | null;
}

export type NoticeStatus =
  'queued' | 'sent' | 'desk' | 'told' | 'not_needed' | 'failed' | 'uncertain' | 'dismissed';
export interface Notice {
  id: string;
  kind: 'due_soon' | 'due_today' | 'overdue' | 'hold_ready';
  step: number;
  memberId: string;
  memberName: string;
  memberPhone: string | null;
  bookTitle: string;
  loanId: string | null;
  dueOn: string | null;
  holdId: string | null;
  releaseAt: string | null;
  status: NoticeStatus;
  deskReason: 'no_email' | 'suspended' | 'no_mail_server' | null;
  subject: string | null;
  body: string | null;
  sentTo: string | null;
  sentAt: string | null;
  toldAt: string | null;
  note: string | null;
  createdAt: string;
}

/** One line of the outbox, as the administrator sees it. */
export interface OutboxEvent {
  id: number;
  topic: string;
  noticeId: string | null;
  kind: Notice['kind'] | null;
  memberId: string | null;
  memberName: string | null;
  status: 'pending' | 'sending' | 'sent' | 'skipped' | 'uncertain' | 'failed' | 'dismissed';
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

export interface Summary {
  titles: number;
  copies: number;
  availableCopies: number;
  members: number;
  openLoans: number;
  overdueLoans: number;
  unpaidFinesMinor: number;
}
