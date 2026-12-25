import Link from 'next/link';
import { formatDate, formatDateTime } from '@/lib/format';
import type { Notice } from '@/lib/types';
import { ActionButton } from './form';
import { Badge, Table, statusTone } from './ui';

export const NOTICE_KINDS: Record<Notice['kind'], string> = {
  due_soon: 'Due soon',
  due_today: 'Due today',
  overdue: 'Overdue',
  hold_ready: 'Ready to pick up',
};

export const NOTICE_STATUSES: Record<Notice['status'], string> = {
  queued: 'Waiting to be sent',
  sent: 'E-mailed',
  desk: 'Tell in person',
  told: 'Told at the desk',
  not_needed: 'No longer needed',
  failed: 'Could not be e-mailed',
  uncertain: 'May not have arrived',
  dismissed: 'Closed by an administrator',
};

const DESK_REASONS: Record<NonNullable<Notice['deskReason']>, string> = {
  no_email: 'The member has no e-mail address',
  suspended: 'The member is suspended',
  no_mail_server: 'No mail server is set up',
};

const about = (n: Notice) =>
  n.dueOn
    ? `due ${formatDate(`${n.dueOn}T12:00:00Z`)}`
    : n.releaseAt
      ? `kept until ${formatDateTime(n.releaseAt)}`
      : '';

function why(n: Notice): string | null {
  if (n.status === 'sent') return `${formatDateTime(n.sentAt)} to ${n.sentTo}`;
  if (n.status === 'told') return formatDateTime(n.toldAt);
  if (n.deskReason) return DESK_REASONS[n.deskReason];
  return n.note;
}

/** What members were told, with the words, and a button for what the desk still has to say. */
export function NoticeTable({ notices, withMember }: { notices: Notice[]; withMember?: boolean }) {
  return (
    <Table head={[...(withMember ? ['Member'] : []), 'Message', 'Status', '']}>
      {notices.map((n) => (
        <tr key={n.id} className="align-top">
          {withMember ? (
            <td className="td">
              <Link className="font-medium hover:underline" href={`/desk/members/${n.memberId}`}>
                {n.memberName}
              </Link>
              {n.memberPhone ? <div className="text-xs text-muted">{n.memberPhone}</div> : null}
            </td>
          ) : null}
          <td className="td max-w-96 whitespace-normal">
            <span className="font-medium">{NOTICE_KINDS[n.kind]}</span>: {n.bookTitle}
            <div className="text-xs text-muted">{about(n)}</div>
            {n.body ? (
              <details className="mt-1 text-xs">
                <summary className="cursor-pointer text-brand">Read the message</summary>
                <p className="mt-1 whitespace-pre-line">{n.body}</p>
              </details>
            ) : null}
          </td>
          <td className="td max-w-72 whitespace-normal">
            <Badge tone={statusTone(n.status)}>{NOTICE_STATUSES[n.status]}</Badge>
            {why(n) ? <div className="mt-1 text-xs text-muted">{why(n)}</div> : null}
          </td>
          <td className="td text-right">
            {n.status === 'desk' || n.status === 'failed' ? (
              <ActionButton label="I told them" path={`/notices/${n.id}/told`} />
            ) : null}
          </td>
        </tr>
      ))}
    </Table>
  );
}
