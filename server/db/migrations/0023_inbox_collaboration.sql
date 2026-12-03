CREATE TABLE "inbox_mention" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"item_id" text NOT NULL,
	"mentioned_user_id" text NOT NULL,
	"author_user_id" text NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_mention_item_user_unique" UNIQUE("item_id","mentioned_user_id")
);
--> statement-breakpoint
ALTER TABLE "conversation_item" DROP CONSTRAINT "item_author";--> statement-breakpoint
ALTER TABLE "conversation" ADD COLUMN "assignee_user_id" text;--> statement-breakpoint
ALTER TABLE "conversation" ADD COLUMN "staff_activity_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversation" ADD COLUMN "waiting_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbox_mention" ADD CONSTRAINT "inbox_mention_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_mention" ADD CONSTRAINT "inbox_mention_item_id_conversation_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."conversation_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_mention" ADD CONSTRAINT "inbox_mention_mentioned_user_id_user_id_fk" FOREIGN KEY ("mentioned_user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_mention" ADD CONSTRAINT "inbox_mention_author_user_id_user_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_inbox_mention_user" ON "inbox_mention" USING btree ("org_id","mentioned_user_id","created_at" DESC,"id" DESC);--> statement-breakpoint
CREATE INDEX "idx_inbox_mention_conversation" ON "inbox_mention" USING btree ("org_id","conversation_id","mentioned_user_id");--> statement-breakpoint
CREATE INDEX "idx_inbox_mine_activity" ON "conversation" USING btree ("org_id","assignee_user_id","status",coalesce("staff_activity_at", "last_message_at") DESC,"id" DESC) WHERE "conversation"."assignee_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_inbox_unassigned_wait" ON "conversation" USING btree ("org_id","status","waiting_since" ASC NULLS LAST,"id" ASC) WHERE "conversation"."assignee_user_id" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_inbox_all_activity" ON "conversation" USING btree ("org_id",coalesce("staff_activity_at", "last_message_at") DESC,"id" DESC);--> statement-breakpoint
ALTER TABLE "conversation_item" ADD CONSTRAINT "item_author" CHECK (("conversation_item"."author_type" = 'customer' AND "conversation_item"."author_user_id" IS NOT NULL AND "conversation_item"."agent_run_id" IS NULL) OR ("conversation_item"."author_type" = 'agent' AND "conversation_item"."author_user_id" IS NULL AND "conversation_item"."agent_run_id" IS NOT NULL AND "conversation_item"."context" IS NULL) OR ("conversation_item"."author_type" = 'staff' AND "conversation_item"."author_user_id" IS NOT NULL AND "conversation_item"."agent_run_id" IS NULL AND "conversation_item"."context" IS NULL) OR ("conversation_item"."author_type" = 'internal_note' AND "conversation_item"."author_user_id" IS NOT NULL AND "conversation_item"."agent_run_id" IS NULL AND "conversation_item"."context" IS NULL) OR ("conversation_item"."author_type" = 'system' AND "conversation_item"."agent_run_id" IS NULL AND "conversation_item"."context" IS NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "conversation_item" VALIDATE CONSTRAINT "item_author";
