import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ActionButton } from '@/components/form';
import { NOTICE_KINDS } from '@/components/notices';
import { Badge, Empty, PageHeader, Pager, Table, num, statusTone } from '@/components/ui';
import { formatDateTime } from '@/lib/format';
import { api, currentUser, qs } from '@/lib/server-api';
import type { OutboxEvent, Page } from '@/lib/types';

export const metadata: Metadata = { title: 'Message delivery', robots: { index: false } };

const STATUSES: Record<OutboxEvent['status'], string> = {
  pending: 'Waiting',
  sending: 'Sending',
  sent: 'Sent',
  skipped: 'Not sent',
  uncertain: 'Uncertain',
  failed: 'Failed',
  dismissed: 'Closed',
};

export default async function DeliveryPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; offset?: string }>;
}) {
  if ((await currentUser())?.role !== 'admin') redirect('/desk');
  const sp = await searchParams;
  const status =
    sp.status === 'all' || (sp.status && sp.status in STATUSES) ? sp.status : 'attention';
  const data = await api<Page<OutboxEvent>>(
    `/outbox-events${qs({ status: status === 'all' ? '' : status, offset: num(sp.offset), limit: 25 })}`,
  );
  return (
    <>
      <PageHeader
        title="Message delivery"
        subtitle="Each message goes out as one e-mail. The ones that stopped wait here for you."
      />
      <form className="no-print mb-4 flex items-end gap-2" method="get">
        <label className="text-sm">
          <span className="mb-1 block text-xs text-muted">Show</span>
          <select className="input" name="status" defaultValue={status}>
            <option value="attention">Waiting for you</option>
            <option value="all">All</option>
            {Object.entries(STATUSES).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </label>
        <button className="btn btn-primary">Filter</button>
      </form>
      {data.items.length === 0 ? (
        <Empty>
          {status === 'attention' ? 'No message is waiting for you.' : 'No messages here.'}
        </Empty>
      ) : (
        <Table head={['Message', 'Member', 'Recorded', 'Status', 'Reason', '']}>
          {data.items.map((e) => (
            <tr key={e.id} className="align-top">
              <td className="td font-medium">{e.kind ? NOTICE_KINDS[e.kind] : e.topic}</td>
              <td className="td">
                {e.memberId ? (
                  <Link className="hover:underline" href={`/desk/members/${e.memberId}`}>
                    {e.memberName}
                  </Link>
                ) : (
                  '–'
                )}
              </td>
              <td className="td">{formatDateTime(e.createdAt)}</td>
              <td className="td">
                <Badge tone={statusTone(e.status)}>{STATUSES[e.status]}</Badge>
              </td>
              <td className="td max-w-72 text-sm whitespace-normal text-muted">{e.lastError}</td>
              <td className="td text-right">
                {e.status === 'failed' || e.status === 'uncertain' ? (
                  <span className="inline-flex gap-2">
                    <ActionButton
                      primary
                      label="Send again"
                      path={`/outbox-events/${e.id}/retry`}
                      confirm={
                        e.status === 'uncertain'
                          ? 'The member may already have this e-mail. Send it again?'
                          : undefined
                      }
                    />
                    <ActionButton
                      label="Close"
                      path={`/outbox-events/${e.id}/dismiss`}
                      confirm="Close this without sending the e-mail?"
                    />
                  </span>
                ) : null}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <Pager page={data.page} path="/desk/delivery" params={{ status }} />
    </>
  );
}
