import type { Metadata } from 'next';
import { NOTICE_STATUSES, NoticeTable } from '@/components/notices';
import { Empty, PageHeader, Pager, num } from '@/components/ui';
import { api, qs } from '@/lib/server-api';
import type { Notice, Page } from '@/lib/types';

export const metadata: Metadata = { title: 'Messages', robots: { index: false } };

const FILTERS: Record<string, string> = {
  to_tell: 'To tell in person now',
  all: 'All',
  ...NOTICE_STATUSES,
};

export default async function NoticesPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; offset?: string }>;
}) {
  const sp = await searchParams;
  const status = sp.status && sp.status in FILTERS ? sp.status : 'to_tell';
  const data = await api<Page<Notice>>(
    `/notices${qs({ status: status === 'all' ? '' : status, offset: num(sp.offset), limit: 25 })}`,
  );
  return (
    <>
      <PageHeader
        title="Messages"
        subtitle="Reminders about due dates and reserved books. Members who cannot be e-mailed are told here, in person or by phone."
      />
      <form className="no-print mb-4 flex items-end gap-2" method="get">
        <label className="text-sm">
          <span className="mb-1 block text-xs text-muted">Show</span>
          <select className="input" name="status" defaultValue={status}>
            {Object.entries(FILTERS).map(([value, text]) => (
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
          {status === 'to_tell' ? 'There is nobody to tell right now.' : 'No messages.'}
        </Empty>
      ) : (
        <NoticeTable notices={data.items} withMember />
      )}
      <Pager page={data.page} path="/desk/notices" params={{ status }} />
    </>
  );
}
