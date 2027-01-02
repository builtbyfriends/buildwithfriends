ALTER TABLE "bwf_tenant"."tenant_github_installation" ADD COLUMN "all_repositories" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bwf_tenant"."tenant_github_installation" ADD COLUMN "repositories" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
-- Accounts that are linked already keep the repositories that their projects and channels work on.
UPDATE "bwf_tenant"."tenant_github_installation" AS "linked" SET "repositories" = ARRAY(
	SELECT "used"."repo" FROM (
		SELECT "tenant_id", "repo" FROM "bwf_tenant"."channel"
		UNION
		SELECT "tenant_id", "repo" FROM "bwf_tenant"."project"
	) AS "used"
	WHERE "used"."tenant_id" = "linked"."tenant_id" AND lower(split_part("used"."repo", '/', 1)) = lower("linked"."account")
);
