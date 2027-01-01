CREATE TABLE "bwf_tenant"."agent_api_token" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"tenant_id" text,
	"name" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"scopes" text NOT NULL,
	"created_at" bigint NOT NULL,
	"last_used_at" bigint,
	"expires_at" bigint,
	"revoked_at" bigint
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."personal_connector_owner" (
	"connection_id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."space_connector" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"provider" text NOT NULL,
	"connection_id" text NOT NULL,
	"display_name" text,
	"status" text DEFAULT 'connected' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "bwf_tenant_agent_api_token_hash_idx" ON "bwf_tenant"."agent_api_token" ("token_hash");--> statement-breakpoint
CREATE INDEX "bwf_tenant_agent_api_token_user_idx" ON "bwf_tenant"."agent_api_token" ("user_id");--> statement-breakpoint
CREATE INDEX "bwf_tenant_personal_connector_owner_user_idx" ON "bwf_tenant"."personal_connector_owner" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bwf_tenant_space_connector_conn_idx" ON "bwf_tenant"."space_connector" ("connection_id");--> statement-breakpoint
CREATE INDEX "bwf_tenant_space_connector_tenant_idx" ON "bwf_tenant"."space_connector" ("tenant_id");--> statement-breakpoint
ALTER TABLE "bwf_tenant"."agent_api_token" ADD CONSTRAINT "agent_api_token_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."agent_api_token" ADD CONSTRAINT "agent_api_token_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."personal_connector_owner" ADD CONSTRAINT "personal_connector_owner_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."space_connector" ADD CONSTRAINT "space_connector_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."space_connector" ADD CONSTRAINT "space_connector_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;