CREATE TABLE "bwf_tenant"."user_email_code" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"email" text NOT NULL,
	"code_hash" text NOT NULL,
	"guesses" integer DEFAULT 0 NOT NULL,
	"expires_at" bigint NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."user_email" (
	"email" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"display_name" text,
	"verified_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "bwf_tenant_user_email_code_user_email_idx" ON "bwf_tenant"."user_email_code" ("user_id","email");--> statement-breakpoint
CREATE INDEX "bwf_tenant_user_email_user_idx" ON "bwf_tenant"."user_email" ("user_id");--> statement-breakpoint
ALTER TABLE "bwf_tenant"."user_email_code" ADD CONSTRAINT "user_email_code_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."user_email" ADD CONSTRAINT "user_email_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
INSERT INTO "bwf_tenant"."user_email" ("email", "user_id", "is_primary", "display_name", "verified_at", "created_at", "updated_at")
SELECT lower("email"), "id", true, NULL, "created_at", "created_at", "updated_at"
FROM "bwf_tenant"."user"
ON CONFLICT ("email") DO NOTHING;