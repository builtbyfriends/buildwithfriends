CREATE TABLE "bwf_tenant"."tenant_block" (
	"tenant_id" text,
	"user_id" text,
	"blocked_by" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "tenant_block_pkey" PRIMARY KEY("tenant_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "bwf_tenant"."tenant_invite_link" (
	"code" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"channel_id" text,
	"role" text NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" bigint,
	"max_uses" integer,
	"uses" integer DEFAULT 0 NOT NULL,
	"cancelled_at" bigint,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_member" ADD COLUMN "landing_channel_id" text;--> statement-breakpoint
CREATE INDEX "bwf_tenant_invite_link_tenant_idx" ON "bwf_tenant"."tenant_invite_link" ("tenant_id");--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_block" ADD CONSTRAINT "tenant_block_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_block" ADD CONSTRAINT "tenant_block_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_block" ADD CONSTRAINT "tenant_block_blocked_by_user_id_fkey" FOREIGN KEY ("blocked_by") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_invite_link" ADD CONSTRAINT "tenant_invite_link_tenant_id_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "bwf_tenant"."tenant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_invite_link" ADD CONSTRAINT "tenant_invite_link_channel_id_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "bwf_tenant"."channel"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_invite_link" ADD CONSTRAINT "tenant_invite_link_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "bwf_tenant"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_member" ADD CONSTRAINT "tenant_member_landing_channel_id_channel_id_fkey" FOREIGN KEY ("landing_channel_id") REFERENCES "bwf_tenant"."channel"("id") ON DELETE SET NULL;