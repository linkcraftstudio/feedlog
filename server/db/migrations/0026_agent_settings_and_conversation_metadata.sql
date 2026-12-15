CREATE TABLE "organization_setting" (
	"org_id" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_setting_org_id_key_pk" PRIMARY KEY("org_id","key")
);
--> statement-breakpoint
ALTER TABLE "conversation" ADD COLUMN "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;