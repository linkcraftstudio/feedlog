-- Foundation: user/member locale columns
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "locale" varchar(16);
--> statement-breakpoint
ALTER TABLE "member_preference" ADD COLUMN IF NOT EXISTS "locale" varchar(16);
--> statement-breakpoint
ALTER TABLE "member_preference" ADD COLUMN IF NOT EXISTS "inbox_translation" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
-- Help Center & Changelog locale versions, content_chunk locale
ALTER TABLE "help_collection" ADD COLUMN IF NOT EXISTS "locales" jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "help_article_locale" (
	"article_id" uuid NOT NULL,
	"locale" varchar(16) NOT NULL,
	"title" varchar(200) NOT NULL DEFAULT '',
	"description" varchar(300),
	"content" text NOT NULL DEFAULT '',
	"published_title" varchar(200),
	"published_description" varchar(300),
	"published_content" text,
	"status" varchar(20) NOT NULL DEFAULT 'draft',
	"tsv" tsvector NOT NULL DEFAULT ''::tsvector,
	"published_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL DEFAULT now(),
	CONSTRAINT "help_article_locale_pkey" PRIMARY KEY("article_id","locale"),
	CONSTRAINT "help_article_locale_article_id_help_article_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."help_article"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_help_article_locale_tsv" ON "help_article_locale" USING gin ("tsv");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_help_article_locale_lookup" ON "help_article_locale" ("locale","status");
--> statement-breakpoint
INSERT INTO "help_article_locale" (
	"article_id",
	"locale",
	"title",
	"description",
	"content",
	"published_title",
	"published_description",
	"published_content",
	"status",
	"tsv",
	"published_at",
	"updated_at"
)
SELECT
	a."id",
	'en',
	a."title",
	a."description",
	a."content",
	CASE WHEN a."status" = 'published' THEN a."title" ELSE NULL END,
	CASE WHEN a."status" = 'published' THEN a."description" ELSE NULL END,
	CASE WHEN a."status" = 'published' THEN a."content" ELSE NULL END,
	a."status",
	a."tsv",
	a."published_at",
	a."updated_at"
FROM "help_article" a
ON CONFLICT ("article_id","locale") DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "changelog_locale" (
	"changelog_id" uuid NOT NULL,
	"locale" varchar(16) NOT NULL,
	"title" varchar(70) NOT NULL DEFAULT '',
	"content" text NOT NULL DEFAULT '',
	"published_title" varchar(70),
	"published_content" text,
	"status" varchar(20) NOT NULL DEFAULT 'draft',
	"published_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL DEFAULT now(),
	CONSTRAINT "changelog_locale_pkey" PRIMARY KEY("changelog_id","locale"),
	CONSTRAINT "changelog_locale_changelog_id_changelog_id_fk" FOREIGN KEY ("changelog_id") REFERENCES "public"."changelog"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_changelog_locale_lookup" ON "changelog_locale" ("locale","status");
--> statement-breakpoint
INSERT INTO "changelog_locale" (
	"changelog_id",
	"locale",
	"title",
	"content",
	"published_title",
	"published_content",
	"status",
	"published_at",
	"updated_at"
)
SELECT
	c."id",
	'en',
	c."title",
	c."content",
	c."published_title",
	c."published_content",
	CASE WHEN c."status" = 'published' THEN 'published' ELSE c."status" END,
	c."published_at",
	c."updated_at"
FROM "changelog" c
ON CONFLICT ("changelog_id","locale") DO NOTHING;
--> statement-breakpoint
ALTER TABLE "content_chunk" ADD COLUMN IF NOT EXISTS "locale" varchar(16) NOT NULL DEFAULT 'en';
--> statement-breakpoint
ALTER TABLE "content_chunk" DROP CONSTRAINT IF EXISTS "content_chunk_content_type_content_id_ordinal_pk";
--> statement-breakpoint
ALTER TABLE "content_chunk" DROP CONSTRAINT IF EXISTS "content_chunk_pkey";
--> statement-breakpoint
ALTER TABLE "content_chunk" DROP CONSTRAINT IF EXISTS "help_article_chunk_article_id_ordinal_pk";
--> statement-breakpoint
ALTER TABLE "content_chunk" ADD CONSTRAINT "content_chunk_pkey" PRIMARY KEY ("content_type","content_id","locale","ordinal");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_content_chunk_org_type_locale" ON "content_chunk" ("org_id","content_type","locale");
--> statement-breakpoint
-- Read-time translation cache (posts, comments, boards, portal welcome, inbox items)
CREATE TABLE IF NOT EXISTS "content_translation" (
	"entity_type" varchar(24) NOT NULL,
	"entity_id" text NOT NULL,
	"locale" varchar(16) NOT NULL,
	"org_id" text NOT NULL,
	"source_locale" varchar(16),
	"source_hash" varchar(64) NOT NULL,
	"status" varchar(16) NOT NULL DEFAULT 'pending',
	"payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
	"updated_at" timestamp with time zone NOT NULL DEFAULT now(),
	CONSTRAINT "content_translation_pkey" PRIMARY KEY("entity_type","entity_id","locale")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_content_translation_org_status" ON "content_translation" ("org_id","status","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_content_translation_entity" ON "content_translation" ("entity_type","entity_id");
