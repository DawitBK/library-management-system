import type { Metadata } from 'next';
import { ReminderChoice } from './reminder-choice';

export const metadata: Metadata = {
  title: 'Reminders before the due date',
  robots: { index: false },
  // The address holds the member's own link; it goes to no other site.
  referrer: 'no-referrer',
};

/** Where the link in a reminder leads. Opening it changes nothing: mail programs open links by themselves. */
export default async function RemindersPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;
  return (
    <div className="mx-auto max-w-md">
      <h1 className="mb-2 text-xl font-semibold tracking-tight">Reminders before the due date</h1>
      <p className="mb-4 text-sm text-muted">
        We write to you shortly before a book is due. You can turn that off. We still tell you on
        the day itself and when a book is late.
      </p>
      <ReminderChoice token={token ?? ''} />
    </div>
  );
}
