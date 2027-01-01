-- Databases created before 7dcf9a39 have the original invite shape: a required "token_hash"
-- column and no one-pending-invite-per-email index. Bring them in line with the schema.
-- Every statement is a no-op on a database created from the current initial migration.
DROP INDEX IF EXISTS "bwf_tenant"."bwf_tenant_invite_token_hash_idx";
--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_invite" DROP COLUMN IF EXISTS "token_hash";
--> statement-breakpoint
-- Keep only the newest pending invite per tenant and email so the unique index can be built.
DELETE FROM "bwf_tenant"."tenant_invite" AS older
USING "bwf_tenant"."tenant_invite" AS newer
WHERE older."accepted_at" IS NULL
	AND newer."accepted_at" IS NULL
	AND older."tenant_id" = newer."tenant_id"
	AND older."email" = newer."email"
	AND (older."created_at", older."id") < (newer."created_at", newer."id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bwf_tenant_invite_pending_email_idx" ON "bwf_tenant"."tenant_invite" ("tenant_id","email") WHERE "accepted_at" IS NULL;
