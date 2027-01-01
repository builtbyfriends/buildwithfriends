CREATE TABLE "bwf_tenant"."tenant_github_installation" (
	"tenant_id" text,
	"installation_id" bigint,
	"account" text NOT NULL,
	"account_type" text NOT NULL,
	"added_by" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "tenant_github_installation_pkey" PRIMARY KEY("tenant_id","installation_id")
);
--> statement-breakpoint
ALTER TABLE "bwf_tenant"."channel" ADD COLUMN "repo" text;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_github_installation" ADD CONSTRAINT "tenant_github_installation_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_github_installation" ADD CONSTRAINT "tenant_github_installation_added_by_user_id_fkey" FOREIGN KEY ("added_by") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;