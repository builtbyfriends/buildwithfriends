SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret_grant" ADD COLUMN IF NOT EXISTS "parent_grant_id" text;--> statement-breakpoint
-- Pre-deduplicate any existing rows before creating new UNIQUE partial indexes so live deploys never fail.
WITH ranked_primary AS (
  SELECT email, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at ASC, email ASC) AS rn
  FROM "bwf_tenant"."user_email"
  WHERE "is_primary" = true
)
UPDATE "bwf_tenant"."user_email" ue
SET "is_primary" = false
FROM ranked_primary rp
WHERE ue.email = rp.email AND rp.rn > 1;--> statement-breakpoint
WITH ranked_personal AS (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY owner_email, lower(name) ORDER BY created_at ASC, id ASC) AS rn
  FROM "bwf_tenant"."secret"
  WHERE "scope" = 'personal' AND "deleted_at" IS NULL
)
UPDATE "bwf_tenant"."secret" s
SET "name" = s."name" || '-' || right(s."id", 6)
FROM ranked_personal rp
WHERE s.id = rp.id AND rp.rn > 1;--> statement-breakpoint
WITH ranked_space AS (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY tenant_id, lower(name) ORDER BY created_at ASC, id ASC) AS rn
  FROM "bwf_tenant"."secret"
  WHERE "scope" = 'space' AND "deleted_at" IS NULL
)
UPDATE "bwf_tenant"."secret" s
SET "name" = s."name" || '-' || right(s."id", 6)
FROM ranked_space rs
WHERE s.id = rs.id AND rs.rn > 1;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_agent_api_token_tenant_idx" ON "bwf_tenant"."agent_api_token" ("tenant_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_project_lower_repo_idx" ON "bwf_tenant"."project" (lower("repo")) WHERE "repo" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_secret_grant_tenant_idx" ON "bwf_tenant"."secret_grant" ("grantee_tenant_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_secret_grant_parent_idx" ON "bwf_tenant"."secret_grant" ("parent_grant_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_secret_intake_owner_idx" ON "bwf_tenant"."secret_intake" ("owner_user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_secret_intake_tenant_idx" ON "bwf_tenant"."secret_intake" ("tenant_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_secret_intake_secret_idx" ON "bwf_tenant"."secret_intake" ("secret_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_secret_owner_user_idx" ON "bwf_tenant"."secret" ("owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bwf_tenant_secret_personal_name_idx" ON "bwf_tenant"."secret" ("owner_email",lower("name")) WHERE "scope" = 'personal' AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bwf_tenant_secret_space_name_idx" ON "bwf_tenant"."secret" ("tenant_id",lower("name")) WHERE "scope" = 'space' AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_block_user_idx" ON "bwf_tenant"."tenant_block" ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_github_installation_id_idx" ON "bwf_tenant"."tenant_github_installation" ("installation_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bwf_tenant_invite_pending_email_lookup_idx" ON "bwf_tenant"."tenant_invite" ("email") WHERE "accepted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bwf_tenant_user_email_primary_idx" ON "bwf_tenant"."user_email" ("user_id") WHERE "is_primary" = true;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."channel" ADD CONSTRAINT "bwf_tenant_channel_tenant_id_uq" UNIQUE ("tenant_id", "id");--> statement-breakpoint
ALTER TABLE "bwf_tenant"."project" ADD CONSTRAINT "bwf_tenant_project_tenant_id_uq" UNIQUE ("tenant_id", "id");--> statement-breakpoint
ALTER TABLE "bwf_tenant"."project_thread" ADD CONSTRAINT "project_thread_tenant_project_fkey" FOREIGN KEY ("tenant_id", "project_id") REFERENCES "bwf_tenant"."project"("tenant_id", "id") ON DELETE CASCADE NOT VALID;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_member" ADD CONSTRAINT "tenant_member_tenant_landing_channel_fkey" FOREIGN KEY ("tenant_id", "landing_channel_id") REFERENCES "bwf_tenant"."channel"("tenant_id", "id") ON DELETE SET NULL ("landing_channel_id") NOT VALID;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_invite_link" ADD CONSTRAINT "tenant_invite_link_tenant_channel_fkey" FOREIGN KEY ("tenant_id", "channel_id") REFERENCES "bwf_tenant"."channel"("tenant_id", "id") ON DELETE SET NULL ("channel_id") NOT VALID;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret_intake" ADD CONSTRAINT "secret_intake_secret_id_secret_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "bwf_tenant"."secret"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret_receipt" DROP CONSTRAINT "secret_receipt_secret_id_secret_id_fkey", ADD CONSTRAINT "secret_receipt_secret_id_secret_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "bwf_tenant"."secret"("id") ON DELETE RESTRICT NOT VALID;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret" ADD CONSTRAINT "secret_scope_tenant_chk" CHECK ((("scope" = 'space' AND "tenant_id" IS NOT NULL) OR ("scope" = 'personal' AND "tenant_id" IS NULL))) NOT VALID;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret_grant" ADD CONSTRAINT "secret_grant_grantee_chk" CHECK (("grantee_email" IS NOT NULL OR "grantee_tenant_id" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_invite_link" ADD CONSTRAINT "tenant_invite_link_uses_chk" CHECK (("uses" >= 0 AND ("max_uses" IS NULL OR "uses" <= "max_uses"))) NOT VALID;
