CREATE SCHEMA "bwf_tenant";
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."app" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"sandbox_workspace_id" text,
	"preview_port" integer DEFAULT 5173 NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."channel" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"opencode_session_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."tenant_invite" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"invited_by" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"accepted_at" bigint,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."tenant_member" (
	"tenant_id" text,
	"user_id" text,
	"role" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "tenant_member_pkey" PRIMARY KEY("tenant_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."tenant" (
	"id" text PRIMARY KEY,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"plan" text DEFAULT 'free' NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."user" (
	"id" text PRIMARY KEY,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"avatar_url" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "bwf_tenant_app_tenant_slug_idx" ON "bwf_tenant"."app" ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "bwf_tenant_app_tenant_idx" ON "bwf_tenant"."app" ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bwf_tenant_channel_tenant_slug_idx" ON "bwf_tenant"."channel" ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "bwf_tenant_channel_tenant_idx" ON "bwf_tenant"."channel" ("tenant_id");--> statement-breakpoint
CREATE INDEX "bwf_tenant_invite_tenant_idx" ON "bwf_tenant"."tenant_invite" ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bwf_tenant_invite_pending_email_idx" ON "bwf_tenant"."tenant_invite" ("tenant_id","email") WHERE "accepted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "bwf_tenant_member_user_idx" ON "bwf_tenant"."tenant_member" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bwf_tenant_slug_idx" ON "bwf_tenant"."tenant" ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "bwf_tenant_user_email_idx" ON "bwf_tenant"."user" ("email");--> statement-breakpoint
ALTER TABLE "bwf_tenant"."app" ADD CONSTRAINT "app_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."channel" ADD CONSTRAINT "channel_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_invite" ADD CONSTRAINT "tenant_invite_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_invite" ADD CONSTRAINT "tenant_invite_invited_by_user_id_fkey" FOREIGN KEY ("invited_by") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_member" ADD CONSTRAINT "tenant_member_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_member" ADD CONSTRAINT "tenant_member_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;