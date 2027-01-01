CREATE TABLE "bwf_tenant"."tenant_ket_source" (
	"tenant_id" text PRIMARY KEY,
	"url" text NOT NULL,
	"api_key" text NOT NULL,
	"gate_url" text,
	"gate_key" text,
	"gate_repo" text,
	"added_by" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_ket_source" ADD CONSTRAINT "tenant_ket_source_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_ket_source" ADD CONSTRAINT "tenant_ket_source_added_by_user_id_fkey" FOREIGN KEY ("added_by") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;