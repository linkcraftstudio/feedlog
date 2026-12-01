ALTER TABLE "post" ADD COLUMN IF NOT EXISTS "status_changed_at" timestamp with time zone;--> statement-breakpoint
UPDATE "post" SET "status_changed_at" = "updated_at" WHERE "status_changed_at" IS NULL;
