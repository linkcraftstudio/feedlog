ALTER TABLE "board" ADD COLUMN "default_visibility" varchar(20) DEFAULT 'public' NOT NULL;
--> statement-breakpoint
ALTER TABLE "board" ADD CONSTRAINT "board_default_visibility_check" CHECK ("default_visibility" IN ('public', 'private'));
--> statement-breakpoint
ALTER TABLE "post" ADD COLUMN "visibility" varchar(20) DEFAULT 'public' NOT NULL;
--> statement-breakpoint
ALTER TABLE "post" ADD CONSTRAINT "post_visibility_check" CHECK ("visibility" IN ('public', 'private'));
--> statement-breakpoint
CREATE INDEX "idx_post_org_visibility_created" ON "post" USING btree ("org_id","visibility","created_at" DESC,"id" DESC);
