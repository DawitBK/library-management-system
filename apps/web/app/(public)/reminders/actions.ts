'use server';

import { headers } from 'next/headers';
import { forwardedFor } from '@/lib/client-ip';
import { API_URL } from '@/lib/session';

export interface ReminderState {
  remindBeforeDue?: boolean;
  error?: string;
}

/** Members have no account: the signed token from their e-mail is what the API checks. */
export async function chooseReminders(
  previous: ReminderState,
  form: FormData,
): Promise<ReminderState> {
  const remindBeforeDue = form.get('remind') === 'on';
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api/v1/reminder-preferences`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...forwardedFor(await headers()) },
      body: JSON.stringify({ token: String(form.get('token') ?? ''), remindBeforeDue }),
      cache: 'no-store',
    });
  } catch {
    return { ...previous, error: 'The library cannot be reached. Try again in a moment.' };
  }
  if (res.ok) return { remindBeforeDue };
  if (res.status === 404 || res.status === 400) {
    return { error: 'This link does not work. Ask at the library desk to change your reminders.' };
  }
  return { ...previous, error: 'That did not work. Try again in a moment.' };
}
