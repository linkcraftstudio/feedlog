-- 1. Extend conversation & conversation_item for multi-channel Inbox support
ALTER TABLE "conversation" ADD COLUMN IF NOT EXISTS "channel" text NOT NULL DEFAULT 'widget';
CREATE INDEX IF NOT EXISTS "idx_conversation_org_channel_time"
  ON "conversation" ("org_id", "channel", "last_message_at" DESC, "id" DESC);

ALTER TABLE "conversation_item" ADD COLUMN IF NOT EXISTS "external_message_id" text;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_conversation_item_external_msg"
  ON "conversation_item" ("external_message_id")
  WHERE "external_message_id" IS NOT NULL;

-- 2. Generic external integration connections (Slack, future WhatsApp/Discord/etc.)
CREATE TABLE IF NOT EXISTS "integration_connection" (
  "id" uuid PRIMARY KEY,
  "org_id" text NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
  "provider" varchar(32) NOT NULL,
  "external_account_id" text NOT NULL,
  "external_account_name" text NOT NULL,
  "bot_external_id" text,
  "credentials_encrypted" text NOT NULL,
  "scopes" text,
  "status" varchar(24) NOT NULL DEFAULT 'active',
  "status_reason" text,
  "settings" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "installed_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "uq_integration_connection_org_account" UNIQUE ("org_id", "provider", "external_account_id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_integration_connection_active_account"
  ON "integration_connection" ("provider", "external_account_id")
  WHERE "status" IN ('active', 'error');
CREATE INDEX IF NOT EXISTS "idx_integration_connection_org_provider"
  ON "integration_connection" ("org_id", "provider", "created_at" ASC);

-- 3. Mounted Inbox channel bindings per integration connection
CREATE TABLE IF NOT EXISTS "integration_channel_binding" (
  "id" uuid PRIMARY KEY,
  "connection_id" uuid NOT NULL REFERENCES "integration_connection"("id") ON DELETE CASCADE,
  "org_id" text NOT NULL,
  "provider" varchar(32) NOT NULL DEFAULT 'slack',
  "external_channel_id" text NOT NULL,
  "external_channel_name" text NOT NULL,
  "channel_type" varchar(24) NOT NULL DEFAULT 'public',
  "is_ready" boolean NOT NULL DEFAULT true,
  "trigger_mode" varchar(16) NOT NULL DEFAULT 'all',
  "enabled" boolean NOT NULL DEFAULT true,
  "config" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "uq_integration_channel_binding" UNIQUE ("connection_id", "external_channel_id")
);
CREATE INDEX IF NOT EXISTS "idx_integration_channel_lookup"
  ON "integration_channel_binding" ("connection_id", "external_channel_id")
  WHERE "enabled" = true;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_integration_channel_active_global"
  ON "integration_channel_binding" ("provider", "external_channel_id")
  WHERE "enabled" = true;

-- 4. External channel user <-> FeedLog user mapping (org-scoped to prevent cross-tenant identity merge)
CREATE TABLE IF NOT EXISTS "external_identity" (
  "id" uuid PRIMARY KEY,
  "org_id" text NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
  "provider" varchar(32) NOT NULL,
  "external_tenant_id" text NOT NULL,
  "external_user_id" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "display_name" text,
  "avatar_url" text,
  "email" text,
  "synced_at" timestamptz NOT NULL DEFAULT now(),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "uq_external_identity_provider_user" UNIQUE ("org_id", "provider", "external_tenant_id", "external_user_id")
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'external_identity' AND column_name = 'org_id'
  ) THEN
    ALTER TABLE "external_identity" ADD COLUMN "org_id" text REFERENCES "organization"("id") ON DELETE CASCADE;
    UPDATE "external_identity" ei
    SET "org_id" = ic."org_id"
    FROM "integration_connection" ic
    WHERE ei."org_id" IS NULL
      AND ic."provider" = ei."provider"
      AND ic."external_account_id" = ei."external_tenant_id";
    DELETE FROM "external_identity" WHERE "org_id" IS NULL;
    ALTER TABLE "external_identity" ALTER COLUMN "org_id" SET NOT NULL;
    ALTER TABLE "external_identity" DROP CONSTRAINT IF EXISTS "uq_external_identity_provider_user";
    ALTER TABLE "external_identity"
      ADD CONSTRAINT "uq_external_identity_provider_user"
      UNIQUE ("org_id", "provider", "external_tenant_id", "external_user_id");
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "idx_external_identity_user" ON "external_identity" ("user_id");
CREATE INDEX IF NOT EXISTS "idx_external_identity_org_user" ON "external_identity" ("org_id", "user_id");

-- 5. Feedback post <-> external thread / Inbox conversation links (1:N)
CREATE TABLE IF NOT EXISTS "post_external_link" (
  "id" uuid PRIMARY KEY,
  "org_id" text NOT NULL,
  "post_id" uuid NOT NULL REFERENCES "post"("id") ON DELETE CASCADE,
  "connection_id" uuid REFERENCES "integration_connection"("id") ON DELETE SET NULL,
  "provider" varchar(32) NOT NULL,
  "external_tenant_id" text NOT NULL DEFAULT '',
  "external_channel_id" text NOT NULL DEFAULT '',
  "external_thread_id" text NOT NULL DEFAULT '',
  "external_message_id" text,
  "conversation_id" uuid REFERENCES "conversation"("id") ON DELETE SET NULL,
  "requester_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
  "created_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
  "last_notified_status" varchar(24),
  "done_notified_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "uq_post_external_link" UNIQUE ("org_id", "post_id", "provider", "external_tenant_id", "external_channel_id", "external_thread_id")
);
ALTER TABLE "post_external_link" ADD COLUMN IF NOT EXISTS "last_notified_status" varchar(24);
ALTER TABLE "post_external_link" ADD COLUMN IF NOT EXISTS "external_tenant_id" text NOT NULL DEFAULT '';
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'post_external_link'
      AND c.conname = 'uq_post_external_link'
      AND array_length(c.conkey, 1) < 6
  ) THEN
    ALTER TABLE "post_external_link" DROP CONSTRAINT "uq_post_external_link";
    ALTER TABLE "post_external_link"
      ADD CONSTRAINT "uq_post_external_link"
      UNIQUE ("org_id", "post_id", "provider", "external_tenant_id", "external_channel_id", "external_thread_id");
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "idx_post_external_link_post" ON "post_external_link" ("org_id", "post_id");
CREATE INDEX IF NOT EXISTS "idx_post_external_link_conv"
  ON "post_external_link" ("org_id", "conversation_id")
  WHERE "conversation_id" IS NOT NULL;

-- 6. External thread <-> Inbox conversation mapping (N:1 for 5-min burst merge)
CREATE TABLE IF NOT EXISTS "conversation_external_thread" (
  "id" uuid PRIMARY KEY,
  "org_id" text NOT NULL,
  "channel" text NOT NULL,
  "external_thread_key" text NOT NULL,
  "conversation_id" uuid NOT NULL REFERENCES "conversation"("id") ON DELETE CASCADE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "uq_conversation_external_thread_key" UNIQUE ("org_id", "channel", "external_thread_key")
);
CREATE INDEX IF NOT EXISTS "idx_conversation_external_thread_conv"
  ON "conversation_external_thread" ("conversation_id");
