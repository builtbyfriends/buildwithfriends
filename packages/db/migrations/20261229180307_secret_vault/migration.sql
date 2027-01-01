CREATE TABLE "bwf_tenant"."secret_grant" (
	"id" text PRIMARY KEY,
	"secret_id" text NOT NULL,
	"grantee_email" text,
	"grantee_tenant_id" text,
	"grantee_agent_id" text,
	"capabilities_json" text NOT NULL,
	"granted_by" text NOT NULL,
	"expires_at" bigint,
	"revoked_at" bigint,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."secret_intake" (
	"id" text PRIMARY KEY,
	"token_hash" text NOT NULL,
	"scope" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"owner_email" text NOT NULL,
	"tenant_id" text,
	"spec_json" text NOT NULL,
	"secret_id" text,
	"expires_at" bigint NOT NULL,
	"completed_at" bigint,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."secret_receipt" (
	"id" text PRIMARY KEY,
	"secret_id" text NOT NULL,
	"version" integer NOT NULL,
	"actor_email" text NOT NULL,
	"actor_agent_id" text,
	"target_host" text,
	"action" text NOT NULL,
	"at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."secret" (
	"id" text PRIMARY KEY,
	"scope" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"owner_email" text NOT NULL,
	"tenant_id" text,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"encrypted_dek" text NOT NULL,
	"encrypted_payload" text NOT NULL,
	"encrypted_metadata" text NOT NULL,
	"kek_id" text NOT NULL,
	"public_key" text,
	"value_hash" text NOT NULL,
	"rotation_strategy" text NOT NULL,
	"next_rotation_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint
);
--> statement-breakpoint
CREATE INDEX "bwf_tenant_secret_grant_secret_idx" ON "bwf_tenant"."secret_grant" ("secret_id");--> statement-breakpoint
CREATE INDEX "bwf_tenant_secret_grant_email_idx" ON "bwf_tenant"."secret_grant" ("grantee_email");--> statement-breakpoint
CREATE UNIQUE INDEX "bwf_tenant_secret_intake_hash_idx" ON "bwf_tenant"."secret_intake" ("token_hash");--> statement-breakpoint
CREATE INDEX "bwf_tenant_secret_receipt_secret_idx" ON "bwf_tenant"."secret_receipt" ("secret_id");--> statement-breakpoint
CREATE INDEX "bwf_tenant_secret_receipt_actor_idx" ON "bwf_tenant"."secret_receipt" ("actor_email");--> statement-breakpoint
CREATE INDEX "bwf_tenant_secret_owner_email_idx" ON "bwf_tenant"."secret" ("owner_email");--> statement-breakpoint
CREATE INDEX "bwf_tenant_secret_tenant_idx" ON "bwf_tenant"."secret" ("tenant_id");--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret_grant" ADD CONSTRAINT "secret_grant_secret_id_secret_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "bwf_tenant"."secret"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret_grant" ADD CONSTRAINT "secret_grant_grantee_tenant_id_tenant_id_fkey" FOREIGN KEY ("grantee_tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret_intake" ADD CONSTRAINT "secret_intake_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret_intake" ADD CONSTRAINT "secret_intake_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret_receipt" ADD CONSTRAINT "secret_receipt_secret_id_secret_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "bwf_tenant"."secret"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret" ADD CONSTRAINT "secret_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."secret" ADD CONSTRAINT "secret_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;