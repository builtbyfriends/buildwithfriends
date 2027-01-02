import type { Channel } from "@bwf/schema/channel"
import type { GitHub } from "@bwf/schema/github"
import type { InviteLink } from "@bwf/schema/invite-link"
import type { Profile } from "@bwf/schema/profile"
import type { Project } from "@bwf/schema/project"
import type { Slug } from "@bwf/schema/schema"
import type { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"
import { sql } from "drizzle-orm"
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgSchema,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core"

export const bwfTenantSchema = pgSchema("bwf_tenant")

export const UserTable = bwfTenantSchema.table(
  "user",
  {
    id: text().$type<User.ID>().primaryKey(),
    email: text().notNull(),
    /** Comes from the sign-in when the account is made. Later only the person changes it. */
    name: text().notNull(),
    avatar_url: text(),
    about: text(),
    picture: text().$type<Profile.Picture>(),
    hue: integer(),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [uniqueIndex("bwf_tenant_user_email_idx").on(table.email)],
)

export const TenantTable = bwfTenantSchema.table(
  "tenant",
  {
    id: text().$type<Tenant.ID>().primaryKey(),
    slug: text().$type<Slug>().notNull(),
    name: text().notNull(),
    plan: text().$type<Tenant.Plan>().notNull().default("free"),
    invites_paused_until: bigint({ mode: "number" }),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [uniqueIndex("bwf_tenant_slug_idx").on(table.slug)],
)

export const TenantMemberTable = bwfTenantSchema.table(
  "tenant_member",
  {
    tenant_id: text()
      .$type<Tenant.ID>()
      .notNull()
      .references(() => TenantTable.id, { onDelete: "cascade" }),
    user_id: text()
      .$type<User.ID>()
      .notNull()
      .references(() => UserTable.id, { onDelete: "cascade" }),
    role: text().$type<Tenant.Role>().notNull(),
    /** The channel their invite link was for, where the app opens the space the first time. */
    landing_channel_id: text()
      .$type<Channel.ID>()
      .references(() => ChannelTable.id, { onDelete: "set null" }),
    /** What they show in this tenant only. Null comes from the user. */
    name: text(),
    about: text(),
    picture: text().$type<Profile.Picture>(),
    hue: integer(),
    /** One of their linked emails. Null is the primary one. */
    email: text(),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenant_id, table.user_id] }),
    index("bwf_tenant_member_user_idx").on(table.user_id),
  ],
)

export const TenantInviteTable = bwfTenantSchema.table(
  "tenant_invite",
  {
    id: text().$type<Tenant.InviteID>().primaryKey(),
    tenant_id: text()
      .$type<Tenant.ID>()
      .notNull()
      .references(() => TenantTable.id, { onDelete: "cascade" }),
    email: text().notNull(),
    role: text().$type<Tenant.Role>().notNull(),
    invited_by: text()
      .$type<User.ID>()
      .notNull()
      .references(() => UserTable.id, { onDelete: "cascade" }),
    expires_at: bigint({ mode: "number" }).notNull(),
    accepted_at: bigint({ mode: "number" }),
    created_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    index("bwf_tenant_invite_tenant_idx").on(table.tenant_id),
    index("bwf_tenant_invite_pending_email_lookup_idx")
      .on(table.email)
      .where(sql`${table.accepted_at} IS NULL`),
    uniqueIndex("bwf_tenant_invite_pending_email_idx")
      .on(table.tenant_id, table.email)
      .where(sql`${table.accepted_at} IS NULL`),
  ],
)

export const ChannelTable = bwfTenantSchema.table(
  "channel",
  {
    id: text().$type<Channel.ID>().primaryKey(),
    tenant_id: text()
      .$type<Tenant.ID>()
      .notNull()
      .references(() => TenantTable.id, { onDelete: "cascade" }),
    slug: text().$type<Slug>().notNull(),
    name: text().notNull(),
    kind: text().$type<Channel.Kind>().notNull(),
    opencode_session_id: text(),
    repo: text().$type<GitHub.RepositoryName>(),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("bwf_tenant_channel_tenant_slug_idx").on(table.tenant_id, table.slug),
    unique("bwf_tenant_channel_tenant_id_uq").on(table.tenant_id, table.id),
    index("bwf_tenant_channel_tenant_idx").on(table.tenant_id),
  ],
)

/** Shareable links into a tenant. Dead links keep their row, so a code is never handed out twice. */
export const TenantInviteLinkTable = bwfTenantSchema.table(
  "tenant_invite_link",
  {
    code: text().$type<InviteLink.Code>().primaryKey(),
    tenant_id: text()
      .$type<Tenant.ID>()
      .notNull()
      .references(() => TenantTable.id, { onDelete: "cascade" }),
    channel_id: text()
      .$type<Channel.ID>()
      .references(() => ChannelTable.id, { onDelete: "set null" }),
    role: text().$type<InviteLink.Role>().notNull(),
    created_by: text()
      .$type<User.ID>()
      .notNull()
      .references(() => UserTable.id, { onDelete: "cascade" }),
    expires_at: bigint({ mode: "number" }),
    max_uses: integer(),
    uses: integer().notNull().default(0),
    cancelled_at: bigint({ mode: "number" }),
    created_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    index("bwf_tenant_invite_link_tenant_idx").on(table.tenant_id),
    check(
      "tenant_invite_link_uses_chk",
      sql`${table.uses} >= 0 AND (${table.max_uses} IS NULL OR ${table.uses} <= ${table.max_uses})`,
    ),
  ],
)

/** People who can't rejoin a tenant through an invite link. */
export const TenantBlockTable = bwfTenantSchema.table(
  "tenant_block",
  {
    tenant_id: text()
      .$type<Tenant.ID>()
      .notNull()
      .references(() => TenantTable.id, { onDelete: "cascade" }),
    user_id: text()
      .$type<User.ID>()
      .notNull()
      .references(() => UserTable.id, { onDelete: "cascade" }),
    blocked_by: text()
      .$type<User.ID>()
      .notNull()
      .references(() => UserTable.id, { onDelete: "cascade" }),
    created_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenant_id, table.user_id] }),
    index("bwf_tenant_block_user_idx").on(table.user_id),
  ],
)

/** GitHub App installations a tenant's members proved they can reach; the tenant's sandboxes use them for git. */
export const TenantGitHubInstallationTable = bwfTenantSchema.table(
  "tenant_github_installation",
  {
    tenant_id: text()
      .$type<Tenant.ID>()
      .notNull()
      .references(() => TenantTable.id, { onDelete: "cascade" }),
    installation_id: bigint({ mode: "number" }).$type<GitHub.InstallationID>().notNull(),
    account: text().notNull(),
    account_type: text().notNull(),
    /** Nothing of a new account is used until someone chooses it. */
    all_repositories: boolean().notNull().default(false),
    repositories: text()
      .$type<GitHub.RepositoryName>()
      .array()
      .notNull()
      .default(sql`'{}'`),
    added_by: text()
      .$type<User.ID>()
      .notNull()
      .references(() => UserTable.id, { onDelete: "cascade" }),
    created_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenant_id, table.installation_id] }),
    index("bwf_tenant_github_installation_id_idx").on(table.installation_id),
  ],
)

/** Per-space Braid Hub source connection for Changes and Runs. */
export const TenantBraidSourceTable = bwfTenantSchema.table("tenant_ket_source", {
  tenant_id: text()
    .$type<Tenant.ID>()
    .primaryKey()
    .references(() => TenantTable.id, { onDelete: "cascade" }),
  url: text().notNull(),
  api_key: text().notNull(),
  gate_url: text(),
  gate_key: text(),
  gate_repo: text().$type<GitHub.RepositoryName>(),
  added_by: text()
    .$type<User.ID>()
    .notNull()
    .references(() => UserTable.id, { onDelete: "cascade" }),
  created_at: bigint({ mode: "number" }).notNull(),
  updated_at: bigint({ mode: "number" }).notNull(),
})

/** First-class Projects inside a space, each owning one shared Coordinator session and its Threads. */
export const ProjectTable = bwfTenantSchema.table(
  "project",
  {
    id: text().$type<Project.ID>().primaryKey(),
    tenant_id: text()
      .$type<Tenant.ID>()
      .notNull()
      .references(() => TenantTable.id, { onDelete: "cascade" }),
    slug: text().$type<Slug>().notNull(),
    name: text().notNull(),
    status: text().$type<Project.Status>(),
    summary: text(),
    icon: text(),
    instructions: text(),
    repo: text().$type<GitHub.RepositoryName>(),
    coordinator_session_id: text(),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("bwf_tenant_project_tenant_slug_idx").on(table.tenant_id, table.slug),
    unique("bwf_tenant_project_tenant_id_uq").on(table.tenant_id, table.id),
    index("bwf_tenant_project_tenant_idx").on(table.tenant_id),
    index("bwf_tenant_project_lower_repo_idx")
      .on(sql`lower(${table.repo})`)
      .where(sql`${table.repo} IS NOT NULL`),
  ],
)

/** First-class Project Threads (coding or readonly) owned by a Project. */
export const ProjectThreadTable = bwfTenantSchema.table(
  "project_thread",
  {
    id: text().$type<Project.ThreadID>().primaryKey(),
    project_id: text()
      .$type<Project.ID>()
      .notNull()
      .references(() => ProjectTable.id, { onDelete: "cascade" }),
    tenant_id: text()
      .$type<Tenant.ID>()
      .notNull()
      .references(() => TenantTable.id, { onDelete: "cascade" }),
    title: text().notNull(),
    mode: text().$type<Project.ThreadMode>().notNull().default("coding"),
    status: text().$type<Project.ThreadStatus>().notNull().default("starting"),
    opencode_session_id: text(),
    branch: text(),
    pr_url: text(),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    index("bwf_tenant_project_thread_project_idx").on(table.project_id),
    index("bwf_tenant_project_thread_tenant_idx").on(table.tenant_id),
    foreignKey({
      columns: [table.tenant_id, table.project_id],
      foreignColumns: [ProjectTable.tenant_id, ProjectTable.id],
      name: "project_thread_tenant_project_fkey",
    }).onDelete("cascade"),
  ],
)

/** Scoped external agent API tokens for Remote MCP Decision Ingress. Stores SHA-256 hash only. */
export const AgentApiTokenTable = bwfTenantSchema.table(
  "agent_api_token",
  {
    id: text().primaryKey(),
    user_id: text()
      .$type<User.ID>()
      .notNull()
      .references(() => UserTable.id, { onDelete: "cascade" }),
    tenant_id: text()
      .$type<Tenant.ID>()
      .references(() => TenantTable.id, { onDelete: "cascade" }),
    name: text().notNull(),
    token_prefix: text().notNull(),
    token_hash: text().notNull(),
    scopes: text().notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
    last_used_at: bigint({ mode: "number" }),
    expires_at: bigint({ mode: "number" }),
    revoked_at: bigint({ mode: "number" }),
  },
  (table) => [
    uniqueIndex("bwf_tenant_agent_api_token_hash_idx").on(table.token_hash),
    index("bwf_tenant_agent_api_token_user_idx").on(table.user_id),
    index("bwf_tenant_agent_api_token_tenant_idx").on(table.tenant_id),
  ],
)

/** Verified email addresses linked to a single BWF user, with an optional per-email display name. */
export const UserEmailTable = bwfTenantSchema.table(
  "user_email",
  {
    email: text().primaryKey(),
    user_id: text()
      .$type<User.ID>()
      .notNull()
      .references(() => UserTable.id, { onDelete: "cascade" }),
    is_primary: boolean().notNull().default(false),
    display_name: text(),
    verified_at: bigint({ mode: "number" }).notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    index("bwf_tenant_user_email_user_idx").on(table.user_id),
    uniqueIndex("bwf_tenant_user_email_primary_idx")
      .on(table.user_id)
      .where(sql`${table.is_primary} = true`),
  ],
)

/** Short-lived 6-digit verification codes for linking an additional email address to a BWF account. */
export const UserEmailCodeTable = bwfTenantSchema.table(
  "user_email_code",
  {
    id: text().primaryKey(),
    user_id: text()
      .$type<User.ID>()
      .notNull()
      .references(() => UserTable.id, { onDelete: "cascade" }),
    email: text().notNull(),
    code_hash: text().notNull(),
    guesses: integer().notNull().default(0),
    expires_at: bigint({ mode: "number" }).notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [index("bwf_tenant_user_email_code_user_email_idx").on(table.user_id, table.email)],
)
