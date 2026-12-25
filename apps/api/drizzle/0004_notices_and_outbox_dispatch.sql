CREATE TABLE "member_notices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" text NOT NULL,
	"step" integer DEFAULT 1 NOT NULL,
	"member_id" uuid NOT NULL,
	"loan_id" uuid,
	"due_on" date,
	"hold_id" uuid,
	"release_at" timestamp with time zone,
	"desk_reason" text,
	"subject" text,
	"body" text,
	"sent_to" text,
	"told_at" timestamp with time zone,
	"told_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_notices_kind_valid" CHECK ("member_notices"."kind" in ('due_soon', 'due_today', 'overdue', 'hold_ready')),
	CONSTRAINT "member_notices_desk_reason_valid" CHECK ("member_notices"."desk_reason" in ('no_email', 'suspended', 'no_mail_server')),
	CONSTRAINT "member_notices_step_valid" CHECK ("member_notices"."step" = 1 or ("member_notices"."kind" = 'overdue' and "member_notices"."step" > 1)),
	CONSTRAINT "member_notices_subject_shape" CHECK (case when "member_notices"."kind" = 'hold_ready'
        then "member_notices"."hold_id" is not null and "member_notices"."release_at" is not null and "member_notices"."loan_id" is null and "member_notices"."due_on" is null
        else "member_notices"."loan_id" is not null and "member_notices"."due_on" is not null and "member_notices"."hold_id" is null and "member_notices"."release_at" is null end),
	CONSTRAINT "member_notices_told_shape" CHECK (("member_notices"."told_at" is null) = ("member_notices"."told_by" is null))
);
--> statement-breakpoint
DROP INDEX "outbox_unprocessed_idx";--> statement-breakpoint
ALTER TABLE "members" ALTER COLUMN "email" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "members" ADD COLUMN "remind_before_due" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "notice_id" uuid;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "lock_token" uuid;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "handed_over_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "member_notices" ADD CONSTRAINT "member_notices_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_notices" ADD CONSTRAINT "member_notices_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_notices" ADD CONSTRAINT "member_notices_hold_id_holds_id_fk" FOREIGN KEY ("hold_id") REFERENCES "public"."holds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_notices" ADD CONSTRAINT "member_notices_told_by_users_id_fk" FOREIGN KEY ("told_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "member_notices_one_per_due_date" ON "member_notices" USING btree ("loan_id","due_on","kind","step") WHERE "member_notices"."loan_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "member_notices_one_per_pickup" ON "member_notices" USING btree ("hold_id","release_at") WHERE "member_notices"."hold_id" is not null;--> statement-breakpoint
CREATE INDEX "member_notices_member_idx" ON "member_notices" USING btree ("member_id","created_at");--> statement-breakpoint
CREATE INDEX "member_notices_desk_idx" ON "member_notices" USING btree ("created_at") WHERE "member_notices"."desk_reason" is not null and "member_notices"."told_at" is null;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_notice_id_member_notices_id_fk" FOREIGN KEY ("notice_id") REFERENCES "public"."member_notices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_one_per_notice" ON "outbox_events" USING btree ("notice_id") WHERE "outbox_events"."notice_id" is not null;--> statement-breakpoint
CREATE INDEX "outbox_due_idx" ON "outbox_events" USING btree ("status","next_attempt_at") WHERE "outbox_events"."processed_at" is null;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_status_valid" CHECK ("outbox_events"."status" in ('pending', 'sending', 'sent', 'skipped', 'uncertain', 'failed', 'dismissed'));