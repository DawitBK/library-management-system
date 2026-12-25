'use client';

import { useActionState } from 'react';
import { Notice } from '@/components/ui';
import { chooseReminders } from './actions';

export function ReminderChoice({ token }: { token: string }) {
  const [state, action, busy] = useActionState(chooseReminders, {});
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="token" value={token} />
      {state.error ? <Notice tone="bad">{state.error}</Notice> : null}
      {state.remindBeforeDue === undefined ? null : (
        <Notice tone="good">
          {state.remindBeforeDue
            ? 'Reminders before the due date are on.'
            : 'Reminders before the due date are off.'}
        </Notice>
      )}
      {state.remindBeforeDue === false ? (
        <button className="btn" name="remind" value="on" disabled={busy}>
          Turn them on again
        </button>
      ) : (
        <button className="btn btn-primary" name="remind" value="off" disabled={busy}>
          Turn them off
        </button>
      )}
    </form>
  );
}
