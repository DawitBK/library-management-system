-- The cut-off for messages to members. Nothing read the outbox before this migration, so whatever is in it is
-- history, not news. It is closed here, with the reason, so that the first start of the dispatcher sends nothing
-- about loans and holds of long ago. Nothing is deleted.
UPDATE outbox_events
SET status = 'skipped',
    processed_at = now(),
    last_error = 'Recorded before messages to members existed'
WHERE processed_at IS NULL;
