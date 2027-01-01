CREATE TABLE "bwf_tenant"."project" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"instructions" text,
	"repo" text,
	"coordinator_session_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."project_thread" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"title" text NOT NULL,
	"mode" text DEFAULT 'coding' NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"opencode_session_id" text,
	"branch" text,
	"pr_url" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "bwf_tenant_project_tenant_slug_idx" ON "bwf_tenant"."project" ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "bwf_tenant_project_tenant_idx" ON "bwf_tenant"."project" ("tenant_id");--> statement-breakpoint
CREATE INDEX "bwf_tenant_project_thread_project_idx" ON "bwf_tenant"."project_thread" ("project_id");--> statement-breakpoint
CREATE INDEX "bwf_tenant_project_thread_tenant_idx" ON "bwf_tenant"."project_thread" ("tenant_id");--> statement-breakpoint
ALTER TABLE "bwf_tenant"."project" ADD CONSTRAINT "project_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."project_thread" ADD CONSTRAINT "project_thread_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "bwf_tenant"."project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."project_thread" ADD CONSTRAINT "project_thread_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;