export * as PostgresControlPlaneStore from "./postgres.js"

import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { InviteLink } from "@bwf/schema/invite-link"
import type { Profile } from "@bwf/schema/profile"
import { Project } from "@bwf/schema/project"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm"
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core"
import { Clock, Effect, Layer, Option, Schema } from "effect"
import { AttentionMcp } from "@bwf/core/attention/mcp"
import {
  AgentApiTokenTable,
  ChannelTable,
  ProjectTable,
  TenantBlockTable,
  TenantGitHubInstallationTable,
  TenantBraidSourceTable,
  TenantInviteLinkTable,
  TenantInviteTable,
  TenantMemberTable,
  TenantTable,
  UserEmailCodeTable,
  UserEmailTable,
  UserTable,
} from "../db/schema.js"
import { ControlPlaneStore } from "./repository.js"

export type PostgresDb = PgAsyncDatabase<PgQueryResultHKT, Record<string, never>>

// Preparation can use 30s of the 60s admission hold. Bound both the SQL
// and the gaps between statements, then check the total before COMMIT.
// Interrupting a JS promise alone would leave a queued DELETE running.
function memberTransaction<A>(db: PostgresDb, write: (tx: PostgresDb) => Promise<A>) {
  return Clock.clockWith((clock) =>
    Effect.tryPromise({
      try: async () => {
        const deadline = clock.currentTimeMillisUnsafe() + 15_000
        return db.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('statement_timeout', '5s', true),
            set_config('idle_in_transaction_session_timeout', '5s', true)`)
          const result = await write(tx)
          if (clock.currentTimeMillisUnsafe() >= deadline) throw new Error("Membership write deadline exceeded")
          return result
        })
      },
      catch: () =>
        new BwfError.ServiceUnavailableError({ message: "Could not confirm membership change. Refresh and retry." }),
    }),
  )
}

const PgErrorCode = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Struct({ code: Schema.optionalKey(Schema.String) })),
})
const decodePgError = Schema.decodeUnknownOption(PgErrorCode)
const isUniqueCode = (record: typeof PgErrorCode.Type) => record.code === "23505" || record.cause?.code === "23505"
const decodeScopes = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
const ROLE_RANK = { owner: 3, admin: 2, member: 1, viewer: 1 } satisfies Record<Tenant.Role, number>

interface SlugNamePatch {
  name?: string
  slug?: typeof TenantTable.$inferInsert.slug
  invites_paused_until?: number | null
  updated_at: number
}

interface EmailUpdatePatch {
  user_id: User.ID
  display_name?: string
  verified_at: number
  updated_at: number
}

export const layer = (db: PostgresDb) =>
  Layer.succeed(
    ControlPlaneStore.Service,
    ControlPlaneStore.Service.of({
      getUser: (userID) =>
        Effect.promise(async () => {
          const row = (await db.select().from(UserTable).where(eq(UserTable.id, userID)).limit(1))[0]
          return row && toUser(row)
        }),

      findUserByEmail: (email) =>
        Effect.promise(async () => {
          const normalized = email.trim().toLowerCase()
          const linked = await db
            .select({ user: UserTable })
            .from(UserEmailTable)
            .innerJoin(UserTable, eq(UserEmailTable.user_id, UserTable.id))
            .where(eq(UserEmailTable.email, normalized))
            .limit(1)
          const row =
            linked[0]?.user ?? (await db.select().from(UserTable).where(eq(UserTable.email, normalized)).limit(1))[0]
          return row && toUser(row)
        }),

      upsertUser: (input) =>
        Effect.promise(async () => {
          const normalized = input.email.trim().toLowerCase()
          return db.transaction(async (tx) => {
            const byID = (await tx.select().from(UserTable).where(eq(UserTable.id, input.id)).limit(1))[0]
            let row: typeof UserTable.$inferSelect | undefined
            if (byID) {
              row = (
                await tx
                  .update(UserTable)
                  .set({ avatar_url: input.avatarURL ?? null, updated_at: input.now })
                  .where(eq(UserTable.id, byID.id))
                  .returning()
              )[0]
            } else {
              const inserted = await tx
                .insert(UserTable)
                .values({
                  id: input.id,
                  email: normalized,
                  name: input.name,
                  avatar_url: input.avatarURL ?? null,
                  created_at: input.now,
                  updated_at: input.now,
                })
                .onConflictDoNothing()
                .returning()
              row = inserted[0]
              if (!row) {
                const existing = (await tx.select().from(UserTable).where(eq(UserTable.email, normalized)).limit(1))[0]
                row = existing
                  ? (
                      await tx
                        .update(UserTable)
                        .set({ avatar_url: input.avatarURL ?? null, updated_at: input.now })
                        .where(eq(UserTable.id, existing.id))
                        .returning()
                    )[0]
                  : (await tx.select().from(UserTable).where(eq(UserTable.id, input.id)).limit(1))[0]
              }
            }
            const linked = await tx
              .select({ email: UserEmailTable.email })
              .from(UserEmailTable)
              .where(eq(UserEmailTable.user_id, row.id))
              .limit(1)
            if (linked.length === 0) {
              await tx
                .insert(UserEmailTable)
                .values({
                  email: row.email,
                  user_id: row.id,
                  is_primary: true,
                  display_name: null,
                  verified_at: input.now,
                  created_at: input.now,
                  updated_at: input.now,
                })
                .onConflictDoNothing()
            }
            return toUser(row)
          })
        }),

      listTenantsForUser: (userID) =>
        Effect.promise(async () => {
          const rows = await db
            .select({
              id: TenantTable.id,
              slug: TenantTable.slug,
              name: TenantTable.name,
              plan: TenantTable.plan,
              role: TenantMemberTable.role,
              landingChannelID: TenantMemberTable.landing_channel_id,
              invitesPausedUntil: TenantTable.invites_paused_until,
              createdAt: TenantTable.created_at,
              updatedAt: TenantTable.updated_at,
            })
            .from(TenantMemberTable)
            .innerJoin(TenantTable, eq(TenantMemberTable.tenant_id, TenantTable.id))
            .where(eq(TenantMemberTable.user_id, userID))
          return rows.map(
            (row) =>
              new Tenant.Summary({
                ...row,
                landingChannelID: row.landingChannelID ?? undefined,
                invitesPausedUntil: row.invitesPausedUntil ?? undefined,
              }),
          )
        }),

      getMembership: (tenantID, userID) =>
        Effect.promise(async () => {
          const rows = await db
            .select({
              tenant: TenantTable,
              role: TenantMemberTable.role,
              landingChannelID: TenantMemberTable.landing_channel_id,
              name: memberName,
              email: memberEmail,
            })
            .from(TenantMemberTable)
            .innerJoin(TenantTable, eq(TenantMemberTable.tenant_id, TenantTable.id))
            .innerJoin(UserTable, eq(TenantMemberTable.user_id, UserTable.id))
            .where(and(eq(TenantMemberTable.tenant_id, tenantID), eq(TenantMemberTable.user_id, userID)))
            .limit(1)
          const row = rows[0]
          if (!row) return undefined
          return {
            role: row.role,
            landingChannelID: row.landingChannelID ?? undefined,
            name: row.name,
            email: row.email,
            tenant: new Tenant.Info({
              id: row.tenant.id,
              slug: row.tenant.slug,
              name: row.tenant.name,
              plan: row.tenant.plan,
              invitesPausedUntil: row.tenant.invites_paused_until ?? undefined,
              createdAt: row.tenant.created_at,
              updatedAt: row.tenant.updated_at,
            }),
          }
        }),

      createTenantWithOwner: (input) =>
        Effect.tryPromise({
          try: () =>
            db.transaction(async (tx) => {
              const inserted = await tx
                .insert(TenantTable)
                .values({
                  id: input.id,
                  slug: input.slug,
                  name: input.name,
                  plan: "free",
                  created_at: input.now,
                  updated_at: input.now,
                })
                .returning()
              const tenant = inserted[0]
              await tx.insert(TenantMemberTable).values({
                tenant_id: tenant.id,
                user_id: input.ownerID,
                role: "owner",
                created_at: input.now,
                updated_at: input.now,
              })
              if (input.defaultChannels.length > 0) {
                await tx.insert(ChannelTable).values(
                  input.defaultChannels.map((channel) => ({
                    id: channel.id,
                    tenant_id: tenant.id,
                    slug: channel.slug,
                    name: channel.name,
                    kind: channel.kind,
                    created_at: input.now,
                    updated_at: input.now,
                  })),
                )
              }
              return new Tenant.Summary({
                id: tenant.id,
                slug: tenant.slug,
                name: tenant.name,
                plan: tenant.plan,
                role: "owner",
                createdAt: tenant.created_at,
                updatedAt: tenant.updated_at,
              })
            }),
          catch: (error) => {
            if (Option.exists(decodePgError(error), isUniqueCode)) {
              return new BwfError.ConflictError({ resource: "tenant", message: "Tenant slug already exists." })
            }
            throw error
          },
        }),

      updateTenant: (input) =>
        Effect.tryPromise({
          try: async () => {
            const patch: SlugNamePatch = { updated_at: input.now }
            if (input.name !== undefined) patch.name = input.name
            if (input.slug !== undefined) patch.slug = input.slug
            if (input.invitesPausedUntil !== undefined) patch.invites_paused_until = input.invitesPausedUntil
            const rows = await db.update(TenantTable).set(patch).where(eq(TenantTable.id, input.tenantID)).returning()
            const row = rows[0]
            if (!row) return undefined
            return new Tenant.Info({
              id: row.id,
              slug: row.slug,
              name: row.name,
              plan: row.plan,
              invitesPausedUntil: row.invites_paused_until ?? undefined,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
            })
          },
          catch: (error) => {
            if (Option.exists(decodePgError(error), isUniqueCode)) {
              return new BwfError.ConflictError({ resource: "tenant", message: "Tenant slug already exists." })
            }
            throw error
          },
        }).pipe(
          Effect.flatMap((updated) =>
            updated
              ? Effect.succeed(updated)
              : Effect.fail(
                  new BwfError.NotFoundError({ resource: "tenant", id: input.tenantID, message: "Tenant not found." }),
                ),
          ),
        ),

      listMemberUserIDsForTenants: (tenantIDs) =>
        Effect.promise(async () => {
          if (tenantIDs.length === 0) return []
          const rows = await db
            .select({ tenantID: TenantMemberTable.tenant_id, userID: TenantMemberTable.user_id })
            .from(TenantMemberTable)
            .where(inArray(TenantMemberTable.tenant_id, [...tenantIDs]))
          return rows
        }),

      listMembers: (tenantID) =>
        Effect.promise(async () => {
          const rows = await db
            .select({ member: TenantMemberTable, user: UserTable })
            .from(TenantMemberTable)
            .innerJoin(UserTable, eq(TenantMemberTable.user_id, UserTable.id))
            .where(eq(TenantMemberTable.tenant_id, tenantID))
          return rows.map((row) => toMember(row.member, row.user))
        }),

      listMemberEmails: (tenantID) =>
        Effect.promise(async () =>
          db
            .select({ userID: TenantMemberTable.user_id, name: memberName, email: memberEmail })
            .from(TenantMemberTable)
            .innerJoin(UserTable, eq(TenantMemberTable.user_id, UserTable.id))
            .where(eq(TenantMemberTable.tenant_id, tenantID)),
        ),

      getProfile: (userID) =>
        Effect.promise(async () => {
          const base = (await db.select().from(UserTable).where(eq(UserTable.id, userID)).limit(1))[0]
          if (!base) return undefined
          const spaces = await db
            .select()
            .from(TenantMemberTable)
            .where(eq(TenantMemberTable.user_id, userID))
            .orderBy(asc(TenantMemberTable.created_at))
          return {
            base: { name: base.name, ...toLook(base) },
            spaces: spaces.map((row) => ({
              tenantID: row.tenant_id,
              name: row.name ?? undefined,
              ...toLook(row),
              email: row.email ?? undefined,
              joinedAt: row.created_at,
            })),
          }
        }),

      updateBaseProfile: (input) =>
        Effect.promise(async () => {
          await db
            .update(UserTable)
            .set({
              name: input.patch.name,
              about: input.patch.about === "" ? null : input.patch.about,
              picture: input.patch.picture,
              hue: input.patch.hue,
              updated_at: input.now,
            })
            .where(eq(UserTable.id, input.userID))
        }),

      updateSpaceProfile: (input) =>
        Effect.gen(function* () {
          const email = input.patch.email?.trim().toLowerCase()
          const outcome = yield* Effect.promise(async () =>
            db.transaction(async (tx) => {
              if (email) {
                // Held until the write, so that an unlink can't pass in between.
                const linked = await tx
                  .select()
                  .from(UserEmailTable)
                  .where(and(eq(UserEmailTable.email, email), eq(UserEmailTable.user_id, input.userID)))
                  .for("update")
                if (linked.length === 0) return "unlinked" as const
              }
              const rows = await tx
                .update(TenantMemberTable)
                .set({
                  name: input.patch.name,
                  about: input.patch.about === "" ? null : input.patch.about,
                  picture: input.patch.picture,
                  hue: input.patch.hue,
                  email: input.patch.email === null ? null : email,
                  updated_at: input.now,
                })
                .where(
                  and(eq(TenantMemberTable.tenant_id, input.tenantID), eq(TenantMemberTable.user_id, input.userID)),
                )
                .returning({ userID: TenantMemberTable.user_id })
              return rows.length > 0 ? ("ok" as const) : ("not_found" as const)
            }),
          )
          if (outcome === "unlinked") {
            return yield* new BwfError.InvalidRequestError({
              message: "Link this email to your account first.",
              field: "email",
            })
          }
          if (outcome === "not_found") {
            return yield* new BwfError.NotFoundError({
              resource: "member",
              id: input.tenantID,
              message: "You are not in this space.",
            })
          }
        }),

      updateMemberRole: (input) =>
        Effect.gen(function* () {
          const outcome = yield* memberTransaction(db, async (tx) => {
            // Lock the tenant row so concurrent owner demotions cannot leave zero owners.
            await tx.select().from(TenantTable).where(eq(TenantTable.id, input.tenantID)).for("update").limit(1)
            const currentRows = await tx
              .select()
              .from(TenantMemberTable)
              .where(and(eq(TenantMemberTable.tenant_id, input.tenantID), eq(TenantMemberTable.user_id, input.userID)))
              .limit(1)
            const existing = currentRows[0]
            if (!existing) return { status: "not_found" as const }
            if (existing.role === "owner" && input.role !== "owner") {
              const owners = await tx
                .select({ userID: TenantMemberTable.user_id })
                .from(TenantMemberTable)
                .where(and(eq(TenantMemberTable.tenant_id, input.tenantID), eq(TenantMemberTable.role, "owner")))
              if (owners.length <= 1) {
                return { status: "last_owner" as const }
              }
            }
            const updated = await tx
              .update(TenantMemberTable)
              .set({ role: input.role, updated_at: input.now })
              .where(and(eq(TenantMemberTable.tenant_id, input.tenantID), eq(TenantMemberTable.user_id, input.userID)))
              .returning()
            const member = updated[0]
            if (!member) return { status: "not_found" as const }
            const users = await tx.select().from(UserTable).where(eq(UserTable.id, input.userID)).limit(1)
            const user = users[0]
            if (!user) return { status: "not_found" as const }
            return {
              status: "ok" as const,
              member: toMember(member, user),
            }
          })
          if (outcome.status === "ok") return outcome.member
          if (outcome.status === "last_owner") {
            return yield* new BwfError.InvalidRequestError({
              message: "Tenant must retain at least one owner.",
              field: "role",
            })
          }
          return yield* new BwfError.NotFoundError({
            resource: "member",
            id: input.userID,
            message: "Member not found.",
          })
        }),

      removeMember: (tenantID, userID) =>
        Effect.gen(function* () {
          const outcome = yield* memberTransaction(db, async (tx) => {
            await tx.select().from(TenantTable).where(eq(TenantTable.id, tenantID)).for("update").limit(1)
            const currentRows = await tx
              .select()
              .from(TenantMemberTable)
              .where(and(eq(TenantMemberTable.tenant_id, tenantID), eq(TenantMemberTable.user_id, userID)))
              .limit(1)
            const existing = currentRows[0]
            if (!existing) return { status: "ok" as const, removed: false }
            if (existing.role === "owner") {
              const owners = await tx
                .select({ userID: TenantMemberTable.user_id })
                .from(TenantMemberTable)
                .where(and(eq(TenantMemberTable.tenant_id, tenantID), eq(TenantMemberTable.role, "owner")))
              if (owners.length <= 1) {
                return { status: "last_owner" as const }
              }
            }
            const deleted = await tx
              .delete(TenantMemberTable)
              .where(and(eq(TenantMemberTable.tenant_id, tenantID), eq(TenantMemberTable.user_id, userID)))
              .returning({ userID: TenantMemberTable.user_id })
            return { status: "ok" as const, removed: deleted.length > 0 }
          })
          if (outcome.status === "last_owner") {
            return yield* new BwfError.InvalidRequestError({
              message: "Tenant must retain at least one owner.",
            })
          }
          return outcome.removed
        }),

      clearLandingChannel: (tenantID, userID) =>
        Effect.promise(async () => {
          await db
            .update(TenantMemberTable)
            .set({ landing_channel_id: null })
            .where(and(eq(TenantMemberTable.tenant_id, tenantID), eq(TenantMemberTable.user_id, userID)))
        }),

      blockMember: (input) =>
        Effect.gen(function* () {
          const outcome = yield* memberTransaction(db, async (tx) => {
            // The same lock joining takes, so a join under way can't slip in behind the block.
            await tx.select().from(TenantTable).where(eq(TenantTable.id, input.tenantID)).for("update").limit(1)
            const isMember = and(
              eq(TenantMemberTable.tenant_id, input.tenantID),
              eq(TenantMemberTable.user_id, input.userID),
            )
            const isBlocked = and(
              eq(TenantBlockTable.tenant_id, input.tenantID),
              eq(TenantBlockTable.user_id, input.userID),
            )
            const users = await tx.select().from(UserTable).where(eq(UserTable.id, input.userID)).limit(1)
            const members = await tx.select().from(TenantMemberTable).where(isMember).limit(1)
            const blocks = await tx.select().from(TenantBlockTable).where(isBlocked).limit(1)
            const user = users[0]
            if (!user || (!members[0] && !blocks[0])) return { status: "not_found" as const }
            if (members[0]?.role === "owner") {
              const owners = await tx
                .select({ userID: TenantMemberTable.user_id })
                .from(TenantMemberTable)
                .where(and(eq(TenantMemberTable.tenant_id, input.tenantID), eq(TenantMemberTable.role, "owner")))
              if (owners.length <= 1) return { status: "last_owner" as const }
            }
            await tx
              .insert(TenantBlockTable)
              .values({
                tenant_id: input.tenantID,
                user_id: input.userID,
                blocked_by: input.blockedBy,
                created_at: input.now,
              })
              .onConflictDoNothing()
            await tx
              .delete(TenantInviteTable)
              .where(
                and(
                  eq(TenantInviteTable.tenant_id, input.tenantID),
                  eq(TenantInviteTable.email, user.email.toLowerCase()),
                  isNull(TenantInviteTable.accepted_at),
                ),
              )
            const deleted = await tx.delete(TenantMemberTable).where(isMember).returning()
            return { status: "ok" as const, removed: deleted.length > 0 }
          })
          if (outcome.status === "last_owner") {
            return yield* new BwfError.InvalidRequestError({ message: "Tenant must retain at least one owner." })
          }
          if (outcome.status === "not_found") {
            return yield* new BwfError.NotFoundError({
              resource: "member",
              id: input.userID,
              message: "Member not found.",
            })
          }
          return { removed: outcome.removed }
        }),

      unblockMember: (tenantID, userID) =>
        Effect.promise(async () => {
          const rows = await db
            .delete(TenantBlockTable)
            .where(and(eq(TenantBlockTable.tenant_id, tenantID), eq(TenantBlockTable.user_id, userID)))
            .returning()
          return rows.length > 0
        }),

      listBlocks: (tenantID) =>
        Effect.promise(async () => {
          const rows = await db
            .select({
              tenantID: TenantBlockTable.tenant_id,
              userID: TenantBlockTable.user_id,
              name: UserTable.name,
              avatarURL: UserTable.avatar_url,
              blockedBy: TenantBlockTable.blocked_by,
              createdAt: TenantBlockTable.created_at,
            })
            .from(TenantBlockTable)
            .innerJoin(UserTable, eq(TenantBlockTable.user_id, UserTable.id))
            .where(eq(TenantBlockTable.tenant_id, tenantID))
            .orderBy(desc(TenantBlockTable.created_at))
          return rows.map((row) => new Tenant.Block({ ...row, avatarURL: row.avatarURL ?? undefined }))
        }),

      createInviteLink: (input) =>
        Effect.promise(async () => {
          const rows = await db
            .insert(TenantInviteLinkTable)
            .values({
              code: input.code,
              tenant_id: input.tenantID,
              channel_id: input.channelID ?? null,
              role: input.role,
              created_by: input.createdBy,
              expires_at: input.expiresAt ?? null,
              max_uses: input.maxUses ?? null,
              created_at: input.now,
            })
            .returning()
          const users = await db
            .select({ name: memberName })
            .from(UserTable)
            .leftJoin(
              TenantMemberTable,
              and(eq(TenantMemberTable.tenant_id, input.tenantID), eq(TenantMemberTable.user_id, UserTable.id)),
            )
            .where(eq(UserTable.id, input.createdBy))
            .limit(1)
          return toInviteLink(rows[0], users[0]?.name ?? "")
        }),

      listInviteLinks: (tenantID, now) =>
        Effect.promise(async () => {
          const rows = await db
            .select({ link: TenantInviteLinkTable, createdByName: memberName })
            .from(TenantInviteLinkTable)
            .innerJoin(UserTable, eq(TenantInviteLinkTable.created_by, UserTable.id))
            .leftJoin(
              TenantMemberTable,
              and(
                eq(TenantMemberTable.tenant_id, TenantInviteLinkTable.tenant_id),
                eq(TenantMemberTable.user_id, TenantInviteLinkTable.created_by),
              ),
            )
            .where(
              and(
                eq(TenantInviteLinkTable.tenant_id, tenantID),
                isNull(TenantInviteLinkTable.cancelled_at),
                or(isNull(TenantInviteLinkTable.expires_at), gt(TenantInviteLinkTable.expires_at, now)),
                or(
                  isNull(TenantInviteLinkTable.max_uses),
                  lt(TenantInviteLinkTable.uses, TenantInviteLinkTable.max_uses),
                ),
              ),
            )
            .orderBy(desc(TenantInviteLinkTable.created_at))
          return rows.map((row) => toInviteLink(row.link, row.createdByName))
        }),

      getInviteLink: (code) =>
        Effect.promise(async () => {
          const rows = await db
            .select({
              link: TenantInviteLinkTable,
              createdByName: memberName,
              tenantName: TenantTable.name,
              invitesPausedUntil: TenantTable.invites_paused_until,
              memberCount: sql<number>`(select count(*)::int from bwf_tenant.tenant_member where tenant_id = ${TenantTable.id})`,
              channel: { id: ChannelTable.id, name: ChannelTable.name, kind: ChannelTable.kind },
            })
            .from(TenantInviteLinkTable)
            .innerJoin(UserTable, eq(TenantInviteLinkTable.created_by, UserTable.id))
            .leftJoin(
              TenantMemberTable,
              and(
                eq(TenantMemberTable.tenant_id, TenantInviteLinkTable.tenant_id),
                eq(TenantMemberTable.user_id, TenantInviteLinkTable.created_by),
              ),
            )
            .innerJoin(TenantTable, eq(TenantInviteLinkTable.tenant_id, TenantTable.id))
            .leftJoin(ChannelTable, eq(TenantInviteLinkTable.channel_id, ChannelTable.id))
            .where(eq(TenantInviteLinkTable.code, code))
            .limit(1)
          const row = rows[0]
          if (!row) return undefined
          return {
            link: toInviteLink(row.link, row.createdByName),
            tenantName: row.tenantName,
            invitesPausedUntil: row.invitesPausedUntil ?? undefined,
            memberCount: Number(row.memberCount),
            channel: row.channel ?? undefined,
          }
        }),

      cancelInviteLink: (code, now) =>
        Effect.promise(async () => {
          const rows = await db
            .update(TenantInviteLinkTable)
            .set({ cancelled_at: now })
            .where(and(eq(TenantInviteLinkTable.code, code), isNull(TenantInviteLinkTable.cancelled_at)))
            .returning()
          return rows.length > 0
        }),

      joinWithInviteLink: (input) =>
        Effect.gen(function* () {
          const outcome = yield* Effect.promise(async () =>
            db.transaction(async (tx) => {
              // Lock the link so two people can't both take its last use.
              const links = await tx
                .select()
                .from(TenantInviteLinkTable)
                .where(eq(TenantInviteLinkTable.code, input.code))
                .for("update")
                .limit(1)
              const link = links[0]
              if (!link) return { status: "not_found" as const }
              // Lock the tenant so a block that lands at the same time wins.
              const tenants = await tx
                .select()
                .from(TenantTable)
                .where(eq(TenantTable.id, link.tenant_id))
                .for("update")
                .limit(1)
              const tenant = tenants[0]
              if (!tenant) return { status: "not_found" as const }
              const joined = (member: typeof TenantMemberTable.$inferSelect, isNew: boolean) => ({
                status: "ok" as const,
                joined: new InviteLink.Joined({
                  tenant: new Tenant.Summary({
                    id: tenant.id,
                    slug: tenant.slug,
                    name: tenant.name,
                    plan: tenant.plan,
                    role: member.role,
                    landingChannelID: member.landing_channel_id ?? undefined,
                    invitesPausedUntil: tenant.invites_paused_until ?? undefined,
                    createdAt: tenant.created_at,
                    updatedAt: tenant.updated_at,
                  }),
                  channelID: link.channel_id ?? undefined,
                  joined: isNew,
                }),
              })

              const members = await tx
                .select()
                .from(TenantMemberTable)
                .where(and(eq(TenantMemberTable.tenant_id, tenant.id), eq(TenantMemberTable.user_id, input.userID)))
                .limit(1)
              if (members[0]) return joined(members[0], false)

              const blocks = await tx
                .select()
                .from(TenantBlockTable)
                .where(and(eq(TenantBlockTable.tenant_id, tenant.id), eq(TenantBlockTable.user_id, input.userID)))
                .limit(1)
              if (blocks[0]) return { status: "blocked" as const }

              const state = InviteLink.state(
                toInviteLink(link, ""),
                input.now,
                tenant.invites_paused_until ?? undefined,
              )
              if (state !== "live") return { status: "dead" as const, state }

              const inserted = await tx
                .insert(TenantMemberTable)
                .values({
                  tenant_id: tenant.id,
                  user_id: input.userID,
                  role: link.role,
                  landing_channel_id: link.channel_id,
                  created_at: input.now,
                  updated_at: input.now,
                })
                .returning()
              await tx
                .update(TenantInviteLinkTable)
                .set({ uses: sql`${TenantInviteLinkTable.uses} + 1` })
                .where(eq(TenantInviteLinkTable.code, link.code))
              return joined(inserted[0], true)
            }),
          )
          if (outcome.status === "ok") return outcome.joined
          if (outcome.status === "blocked") {
            return yield* new BwfError.ForbiddenError({ message: "You can't join this space." })
          }
          if (outcome.status === "dead") {
            return yield* new BwfError.InvalidRequestError({ message: InviteLink.deadMessage[outcome.state] })
          }
          return yield* new BwfError.NotFoundError({
            resource: "invite-link",
            id: input.code,
            message: "Invite link not found.",
          })
        }),

      listInvitesForTenant: (tenantID) =>
        Effect.promise(async () => {
          const rows = await db
            .select()
            .from(TenantInviteTable)
            .where(and(eq(TenantInviteTable.tenant_id, tenantID), isNull(TenantInviteTable.accepted_at)))
          return rows.map(
            (row) =>
              new Tenant.Invite({
                id: row.id,
                tenantID: row.tenant_id,
                email: row.email,
                role: row.role,
                invitedBy: row.invited_by,
                expiresAt: row.expires_at,
                acceptedAt: row.accepted_at ?? undefined,
                createdAt: row.created_at,
              }),
          )
        }),

      listPendingInvitesForEmail: (email, now) =>
        Effect.promise(async () => {
          const rows = await db
            .select({
              id: TenantInviteTable.id,
              tenantID: TenantInviteTable.tenant_id,
              tenantName: TenantTable.name,
              tenantSlug: TenantTable.slug,
              email: TenantInviteTable.email,
              role: TenantInviteTable.role,
              invitedBy: TenantInviteTable.invited_by,
              expiresAt: TenantInviteTable.expires_at,
              createdAt: TenantInviteTable.created_at,
            })
            .from(TenantInviteTable)
            .innerJoin(TenantTable, eq(TenantInviteTable.tenant_id, TenantTable.id))
            .where(
              and(
                eq(TenantInviteTable.email, email.toLowerCase()),
                isNull(TenantInviteTable.accepted_at),
                gt(TenantInviteTable.expires_at, now),
              ),
            )
          return rows.map((row) => new Tenant.PendingInvite(row))
        }),

      listPendingInvitesForEmails: (emails, now) => {
        const normalized = Array.from(new Set(emails.map((email) => email.toLowerCase())))
        if (normalized.length === 0) return Effect.succeed([])
        return Effect.promise(async () => {
          const rows = await db
            .select({
              id: TenantInviteTable.id,
              tenantID: TenantInviteTable.tenant_id,
              tenantName: TenantTable.name,
              tenantSlug: TenantTable.slug,
              email: TenantInviteTable.email,
              role: TenantInviteTable.role,
              invitedBy: TenantInviteTable.invited_by,
              expiresAt: TenantInviteTable.expires_at,
              createdAt: TenantInviteTable.created_at,
            })
            .from(TenantInviteTable)
            .innerJoin(TenantTable, eq(TenantInviteTable.tenant_id, TenantTable.id))
            .where(
              and(
                inArray(TenantInviteTable.email, normalized),
                isNull(TenantInviteTable.accepted_at),
                gt(TenantInviteTable.expires_at, now),
              ),
            )
          return rows.map((row) => new Tenant.PendingInvite(row))
        })
      },

      acceptInvite: (input) =>
        Effect.gen(function* () {
          const outcome = yield* Effect.promise(async () =>
            db.transaction(async (tx) => {
              const inviteLookup = await tx
                .select({ tenant_id: TenantInviteTable.tenant_id })
                .from(TenantInviteTable)
                .where(eq(TenantInviteTable.id, input.inviteID))
                .limit(1)
              const inviteTenantID = inviteLookup[0]?.tenant_id
              if (!inviteTenantID) return { status: "not_found" as const, resource: "invite", id: input.inviteID }

              // Lock TenantTable before TenantInviteTable to match blockMember's lock order.
              const tenantRows = await tx
                .select()
                .from(TenantTable)
                .where(eq(TenantTable.id, inviteTenantID))
                .for("update")
                .limit(1)
              const tenant = tenantRows[0]
              if (!tenant) return { status: "not_found" as const, resource: "tenant", id: inviteTenantID }

              const inviteRows = await tx
                .select()
                .from(TenantInviteTable)
                .where(and(eq(TenantInviteTable.id, input.inviteID), isNull(TenantInviteTable.accepted_at)))
                .for("update")
                .limit(1)
              const invite = inviteRows[0]
              if (!invite) return { status: "not_found" as const, resource: "invite", id: input.inviteID }
              if (!input.emails.includes(invite.email.toLowerCase())) {
                return { status: "forbidden" as const }
              }
              if (invite.expires_at <= input.now) {
                return { status: "expired" as const }
              }

              await tx
                .insert(TenantMemberTable)
                .values({
                  tenant_id: tenant.id,
                  user_id: input.userID,
                  role: invite.role,
                  created_at: input.now,
                  updated_at: input.now,
                })
                .onConflictDoNothing()
              const memberRows = await tx
                .select()
                .from(TenantMemberTable)
                .where(and(eq(TenantMemberTable.tenant_id, tenant.id), eq(TenantMemberTable.user_id, input.userID)))
                .limit(1)
              const role = memberRows[0]?.role ?? invite.role
              // An admin inviting a blocked person by email is how they are let back in.
              await tx
                .delete(TenantBlockTable)
                .where(and(eq(TenantBlockTable.tenant_id, tenant.id), eq(TenantBlockTable.user_id, input.userID)))
              await tx
                .update(TenantInviteTable)
                .set({ accepted_at: input.now })
                .where(eq(TenantInviteTable.id, invite.id))

              return {
                status: "ok" as const,
                summary: new Tenant.Summary({
                  id: tenant.id,
                  slug: tenant.slug,
                  name: tenant.name,
                  plan: tenant.plan,
                  role,
                  createdAt: tenant.created_at,
                  updatedAt: tenant.updated_at,
                }),
              }
            }),
          )
          if (outcome.status === "ok") return outcome.summary
          if (outcome.status === "forbidden") {
            return yield* new BwfError.ForbiddenError({
              message: "This invitation belongs to a different email address.",
            })
          }
          if (outcome.status === "expired") {
            return yield* new BwfError.InvalidRequestError({ message: "This invitation has expired." })
          }
          return yield* new BwfError.NotFoundError({
            resource: outcome.resource,
            id: outcome.id,
            message: "Invitation not found.",
          })
        }),

      createInvite: (input) =>
        Effect.tryPromise({
          try: () =>
            db.transaction(async (tx) => {
              const normalizedEmail = input.email.toLowerCase()
              // Replace any expired unaccepted invite for this email so expiry never permanently blocks re-inviting.
              await tx
                .delete(TenantInviteTable)
                .where(
                  and(
                    eq(TenantInviteTable.tenant_id, input.tenantID),
                    eq(TenantInviteTable.email, normalizedEmail),
                    isNull(TenantInviteTable.accepted_at),
                    lte(TenantInviteTable.expires_at, input.now),
                  ),
                )
              const rows = await tx
                .insert(TenantInviteTable)
                .values({
                  id: input.id,
                  tenant_id: input.tenantID,
                  email: normalizedEmail,
                  role: input.role,
                  invited_by: input.invitedBy,
                  expires_at: input.expiresAt,
                  created_at: input.now,
                })
                .returning()
              const row = rows[0]
              return new Tenant.Invite({
                id: row.id,
                tenantID: row.tenant_id,
                email: row.email,
                role: row.role,
                invitedBy: row.invited_by,
                expiresAt: row.expires_at,
                acceptedAt: row.accepted_at ?? undefined,
                createdAt: row.created_at,
              })
            }),
          catch: (error) => {
            if (Option.exists(decodePgError(error), isUniqueCode)) {
              return new BwfError.ConflictError({
                resource: "invite",
                message: "A pending invitation already exists for this email.",
              })
            }
            throw error
          },
        }),

      cancelInvite: (tenantID, inviteID) =>
        Effect.promise(async () => {
          const rows = await db
            .delete(TenantInviteTable)
            .where(
              and(
                eq(TenantInviteTable.id, inviteID),
                eq(TenantInviteTable.tenant_id, tenantID),
                isNull(TenantInviteTable.accepted_at),
              ),
            )
            .returning({ email: TenantInviteTable.email })
          return rows[0]
        }),

      listChannels: (tenantID) =>
        Effect.promise(async () => {
          const rows = await db.select().from(ChannelTable).where(eq(ChannelTable.tenant_id, tenantID))
          return rows.map(toChannelInfo)
        }),

      getChannel: (tenantID, channelID) =>
        Effect.promise(async () => {
          const rows = await db
            .select()
            .from(ChannelTable)
            .where(and(eq(ChannelTable.tenant_id, tenantID), eq(ChannelTable.id, channelID)))
            .limit(1)
          return rows[0] ? toChannelInfo(rows[0]) : undefined
        }),

      createChannel: (input) =>
        Effect.tryPromise({
          try: async () => {
            const rows = await db
              .insert(ChannelTable)
              .values({
                id: input.id,
                tenant_id: input.tenantID,
                slug: input.slug,
                name: input.name,
                kind: input.kind,
                opencode_session_id: input.openCodeSessionID ?? null,
                created_at: input.now,
                updated_at: input.now,
              })
              .returning()
            return toChannelInfo(rows[0])
          },
          catch: (error) => {
            if (Option.exists(decodePgError(error), isUniqueCode)) {
              return new BwfError.ConflictError({
                resource: "channel",
                message: "Channel slug already exists in tenant.",
              })
            }
            throw error
          },
        }),

      bindChannelSession: (input) =>
        Effect.promise(async () => {
          const rows = await db
            .update(ChannelTable)
            .set({ opencode_session_id: input.openCodeSessionID, updated_at: input.now })
            .where(and(eq(ChannelTable.tenant_id, input.tenantID), eq(ChannelTable.id, input.channelID)))
            .returning()
          return rows[0] ? toChannelInfo(rows[0]) : undefined
        }).pipe(
          Effect.flatMap((channel) =>
            channel
              ? Effect.succeed(channel)
              : Effect.fail(
                  new BwfError.NotFoundError({
                    resource: "channel",
                    id: input.channelID,
                    message: "Channel not found.",
                  }),
                ),
          ),
        ),

      setChannelRepo: (input) =>
        Effect.promise(async () => {
          const rows = await db
            .update(ChannelTable)
            .set({ repo: input.repo, updated_at: input.now })
            .where(and(eq(ChannelTable.tenant_id, input.tenantID), eq(ChannelTable.id, input.channelID)))
            .returning()
          return rows[0] ? toChannelInfo(rows[0]) : undefined
        }).pipe(
          Effect.flatMap((channel) =>
            channel
              ? Effect.succeed(channel)
              : Effect.fail(
                  new BwfError.NotFoundError({
                    resource: "channel",
                    id: input.channelID,
                    message: "Channel not found.",
                  }),
                ),
          ),
        ),

      updateChannel: (input) =>
        Effect.tryPromise({
          try: async () => {
            const patch: SlugNamePatch = { updated_at: input.now }
            if (input.name !== undefined) patch.name = input.name
            if (input.slug !== undefined) patch.slug = input.slug
            const rows = await db
              .update(ChannelTable)
              .set(patch)
              .where(and(eq(ChannelTable.tenant_id, input.tenantID), eq(ChannelTable.id, input.channelID)))
              .returning()
            return rows[0] ? toChannelInfo(rows[0]) : undefined
          },
          catch: (error) => {
            if (Option.exists(decodePgError(error), isUniqueCode)) {
              return new BwfError.ConflictError({
                resource: "channel",
                message: "Channel slug already exists in tenant.",
              })
            }
            throw error
          },
        }).pipe(
          Effect.flatMap((channel) =>
            channel
              ? Effect.succeed(channel)
              : Effect.fail(
                  new BwfError.NotFoundError({
                    resource: "channel",
                    id: input.channelID,
                    message: "Channel not found.",
                  }),
                ),
          ),
        ),

      deleteChannel: (tenantID, channelID) =>
        Effect.promise(async () => {
          const rows = await db
            .delete(ChannelTable)
            .where(and(eq(ChannelTable.tenant_id, tenantID), eq(ChannelTable.id, channelID)))
            .returning()
          return rows.length > 0
        }),

      listGitHubInstallations: (tenantID) =>
        Effect.promise(async () => {
          const rows = await db
            .select()
            .from(TenantGitHubInstallationTable)
            .where(eq(TenantGitHubInstallationTable.tenant_id, tenantID))
          return rows.map(toInstallation)
        }),

      listTenantIDsByGitHubInstallation: (installationID) =>
        Effect.promise(async () => {
          const rows = await db
            .select({ tenant_id: TenantGitHubInstallationTable.tenant_id })
            .from(TenantGitHubInstallationTable)
            .where(eq(TenantGitHubInstallationTable.installation_id, installationID))
          return rows.map((row) => Tenant.ID.make(row.tenant_id))
        }),

      addGitHubInstallations: (input) =>
        Effect.promise(async () => {
          if (input.installations.length > 0) {
            await db
              .insert(TenantGitHubInstallationTable)
              .values(
                input.installations.map((installation) => ({
                  tenant_id: input.tenantID,
                  installation_id: installation.id,
                  account: installation.account,
                  account_type: installation.accountType,
                  added_by: input.addedBy,
                  created_at: input.now,
                })),
              )
              .onConflictDoNothing()
          }
          const rows = await db
            .select()
            .from(TenantGitHubInstallationTable)
            .where(eq(TenantGitHubInstallationTable.tenant_id, input.tenantID))
          return rows.map(toInstallation)
        }),

      chooseGitHubRepositories: (tenantID, installationID, choice) =>
        Effect.promise(async () => {
          const [row] = await db
            .update(TenantGitHubInstallationTable)
            .set({
              all_repositories: choice.allRepositories,
              repositories: choice.allRepositories ? [] : [...choice.repositories],
            })
            .where(
              and(
                eq(TenantGitHubInstallationTable.tenant_id, tenantID),
                eq(TenantGitHubInstallationTable.installation_id, installationID),
              ),
            )
            .returning()
          return row && toInstallation(row)
        }),

      removeGitHubInstallation: (tenantID, installationID) =>
        Effect.promise(async () => {
          const rows = await db
            .delete(TenantGitHubInstallationTable)
            .where(
              and(
                eq(TenantGitHubInstallationTable.tenant_id, tenantID),
                eq(TenantGitHubInstallationTable.installation_id, installationID),
              ),
            )
            .returning()
          return rows.length > 0
        }),

      getBraidSource: (tenantID) =>
        Effect.promise(async () => {
          const [row] = await db
            .select()
            .from(TenantBraidSourceTable)
            .where(eq(TenantBraidSourceTable.tenant_id, tenantID))
            .limit(1)
          return row ? toBraidSource(row) : undefined
        }),

      setBraidSource: (input) =>
        Effect.promise(async () => {
          const [row] = await db
            .insert(TenantBraidSourceTable)
            .values({
              tenant_id: input.tenantID,
              url: input.url,
              api_key: input.apiKey,
              gate_url: input.gateUrl ?? null,
              gate_key: input.gateKey ?? null,
              gate_repo: input.gateRepo ?? null,
              added_by: input.addedBy,
              created_at: input.now,
              updated_at: input.now,
            })
            .onConflictDoUpdate({
              target: TenantBraidSourceTable.tenant_id,
              set: {
                url: input.url,
                api_key: input.apiKey,
                gate_url: input.gateUrl ?? null,
                gate_key: input.gateKey ?? null,
                gate_repo: input.gateRepo ?? null,
                added_by: input.addedBy,
                updated_at: input.now,
              },
            })
            .returning()
          return toBraidSource(row)
        }),

      removeBraidSource: (tenantID) =>
        Effect.promise(async () => {
          const rows = await db
            .delete(TenantBraidSourceTable)
            .where(eq(TenantBraidSourceTable.tenant_id, tenantID))
            .returning()
          return rows.length > 0
        }),

      listProjects: (tenantID) =>
        Effect.promise(async () => {
          const rows = await db
            .select()
            .from(ProjectTable)
            .where(eq(ProjectTable.tenant_id, tenantID))
            .orderBy(ProjectTable.created_at)
          return rows.map(toProjectInfo)
        }),

      getProject: (tenantID, projectID) =>
        Effect.promise(async () => {
          const rows = await db
            .select()
            .from(ProjectTable)
            .where(and(eq(ProjectTable.tenant_id, tenantID), eq(ProjectTable.id, projectID)))
            .limit(1)
          return rows[0] ? toProjectInfo(rows[0]) : undefined
        }),

      createProject: (input) =>
        Effect.tryPromise({
          try: async () => {
            const rows = await db
              .insert(ProjectTable)
              .values({
                id: input.id,
                tenant_id: input.tenantID,
                slug: input.slug,
                name: input.name,
                status: input.status ?? "in_progress",
                summary: input.summary ?? null,
                icon: input.icon ?? null,
                instructions: input.instructions ?? null,
                repo: input.repo ?? null,
                created_at: input.now,
                updated_at: input.now,
              })
              .returning()
            return toProjectInfo(rows[0])
          },
          catch: (error) => {
            if (Option.exists(decodePgError(error), isUniqueCode)) {
              return new BwfError.ConflictError({
                resource: "project",
                message: "Project slug already exists in tenant.",
              })
            }
            throw error
          },
        }),

      updateProject: (input) =>
        Effect.promise(async () => {
          const patch: Partial<typeof ProjectTable.$inferInsert> = { updated_at: input.now }
          if (input.name !== undefined) patch.name = input.name
          if (input.status !== undefined) patch.status = input.status
          if (input.summary !== undefined) patch.summary = input.summary
          if (input.icon !== undefined) patch.icon = input.icon
          if (input.instructions !== undefined) patch.instructions = input.instructions
          if (input.repo !== undefined) patch.repo = input.repo
          const rows = await db
            .update(ProjectTable)
            .set(patch)
            .where(and(eq(ProjectTable.tenant_id, input.tenantID), eq(ProjectTable.id, input.projectID)))
            .returning()
          return rows[0] ? toProjectInfo(rows[0]) : undefined
        }).pipe(
          Effect.flatMap((project) =>
            project
              ? Effect.succeed(project)
              : Effect.fail(
                  new BwfError.NotFoundError({
                    resource: "project",
                    id: input.projectID,
                    message: "Project not found.",
                  }),
                ),
          ),
        ),

      bindProjectCoordinatorSession: (input) =>
        Effect.promise(async () => {
          const rows = await db
            .update(ProjectTable)
            .set({ coordinator_session_id: input.coordinatorSessionID, updated_at: input.now })
            .where(and(eq(ProjectTable.tenant_id, input.tenantID), eq(ProjectTable.id, input.projectID)))
            .returning()
          return rows[0] ? toProjectInfo(rows[0]) : undefined
        }).pipe(
          Effect.flatMap((project) =>
            project
              ? Effect.succeed(project)
              : Effect.fail(
                  new BwfError.NotFoundError({
                    resource: "project",
                    id: input.projectID,
                    message: "Project not found.",
                  }),
                ),
          ),
        ),

      deleteProject: (tenantID, projectID) =>
        Effect.promise(async () => {
          const rows = await db
            .delete(ProjectTable)
            .where(and(eq(ProjectTable.tenant_id, tenantID), eq(ProjectTable.id, projectID)))
            .returning()
          return rows.length > 0
        }),

      findProjectsByRepo: (repo) =>
        Effect.promise(async () => {
          const rows = await db
            .select()
            .from(ProjectTable)
            .where(sql`lower(${ProjectTable.repo}) = ${repo.toLowerCase()}`)
          return rows.map(toProjectInfo)
        }),

      createAgentApiToken: (input) =>
        Effect.promise(async () => {
          const rows = await db
            .insert(AgentApiTokenTable)
            .values({
              id: input.id,
              user_id: input.userID,
              tenant_id: input.tenantID ?? null,
              name: input.name,
              token_prefix: input.tokenPrefix,
              token_hash: input.tokenHash,
              scopes: JSON.stringify(input.scopes),
              created_at: input.now,
              last_used_at: null,
              expires_at: input.expiresAt ?? null,
              revoked_at: null,
            })
            .returning()
          return toAgentApiTokenRecord(rows[0])
        }),

      listAgentApiTokens: (userID) =>
        Effect.promise(async () => {
          const rows = await db
            .select()
            .from(AgentApiTokenTable)
            .where(eq(AgentApiTokenTable.user_id, userID))
            .orderBy(desc(AgentApiTokenTable.created_at))
          return rows.map(toAgentApiTokenRecord)
        }),

      findAgentApiTokenByHash: (tokenHash) =>
        Effect.promise(async () => {
          const rows = await db
            .select()
            .from(AgentApiTokenTable)
            .where(eq(AgentApiTokenTable.token_hash, tokenHash))
            .limit(1)
          const row = rows[0]
          return row ? toAgentApiTokenRecord(row) : undefined
        }),

      touchAgentApiTokenLastUsed: (id, now) =>
        Effect.promise(async () => {
          await db.update(AgentApiTokenTable).set({ last_used_at: now }).where(eq(AgentApiTokenTable.id, id))
        }),

      revokeAgentApiToken: (userID, tokenID, now) =>
        Effect.promise(async () => {
          const rows = await db
            .update(AgentApiTokenTable)
            .set({ revoked_at: now })
            .where(
              and(
                eq(AgentApiTokenTable.id, tokenID),
                eq(AgentApiTokenTable.user_id, userID),
                isNull(AgentApiTokenTable.revoked_at),
              ),
            )
            .returning({ id: AgentApiTokenTable.id })
          return rows.length > 0
        }),

      listUserEmails: (userID) =>
        Effect.promise(async () => {
          const rows = await db
            .select()
            .from(UserEmailTable)
            .where(eq(UserEmailTable.user_id, userID))
            .orderBy(desc(UserEmailTable.is_primary), UserEmailTable.created_at)
          return rows.map(toLinkedEmail)
        }),

      createEmailLinkCode: (input) =>
        Effect.promise(async () => {
          const normalized = input.email.trim().toLowerCase()
          await db.transaction(async (tx) => {
            await tx
              .delete(UserEmailCodeTable)
              .where(and(eq(UserEmailCodeTable.user_id, input.userID), eq(UserEmailCodeTable.email, normalized)))
            await tx.insert(UserEmailCodeTable).values({
              id: input.id,
              user_id: input.userID,
              email: normalized,
              code_hash: input.codeHash,
              guesses: 0,
              expires_at: input.expiresAt,
              created_at: input.now,
            })
          })
        }),

      verifyAndLinkUserEmail: (input) =>
        Effect.gen(function* () {
          const normalized = input.email.trim().toLowerCase()
          const outcome = yield* Effect.promise(async () =>
            db.transaction(async (tx) => {
              const pendingRows = await tx
                .select()
                .from(UserEmailCodeTable)
                .where(
                  and(
                    eq(UserEmailCodeTable.user_id, input.userID),
                    eq(UserEmailCodeTable.email, normalized),
                    gt(UserEmailCodeTable.expires_at, input.now),
                  ),
                )
                .orderBy(desc(UserEmailCodeTable.created_at))
                .for("update")
                .limit(1)
              const pending = pendingRows[0]
              if (!pending) {
                return { ok: false as const, message: "Verification code expired or not found." }
              }
              if (!AttentionMcp.constantTimeEqual(pending.code_hash, input.codeHash)) {
                const nextGuesses = pending.guesses + 1
                if (nextGuesses >= 5) {
                  await tx.delete(UserEmailCodeTable).where(eq(UserEmailCodeTable.id, pending.id))
                } else {
                  await tx
                    .update(UserEmailCodeTable)
                    .set({ guesses: nextGuesses })
                    .where(eq(UserEmailCodeTable.id, pending.id))
                }
                return { ok: false as const, message: "Incorrect verification code." }
              }
              await tx.delete(UserEmailCodeTable).where(eq(UserEmailCodeTable.id, pending.id))

              const existingLink = (
                await tx.select().from(UserEmailTable).where(eq(UserEmailTable.email, normalized)).limit(1)
              )[0]
              const existingUser = (
                await tx.select().from(UserTable).where(eq(UserTable.email, normalized)).limit(1)
              )[0]
              const existingOwner = existingLink?.user_id ?? existingUser?.id
              let mergedUserID: User.ID | undefined

              if (existingOwner && existingOwner !== input.userID) {
                mergedUserID = existingOwner
                const other = (await tx.select().from(UserTable).where(eq(UserTable.id, existingOwner)).limit(1))[0]
                const roleRank = (role: Tenant.Role) => ROLE_RANK[role]
                const otherMembers = await tx
                  .select()
                  .from(TenantMemberTable)
                  .where(eq(TenantMemberTable.user_id, existingOwner))
                const myMembers = await tx
                  .select()
                  .from(TenantMemberTable)
                  .where(eq(TenantMemberTable.user_id, input.userID))
                const myByTenant = new Map(myMembers.map((m) => [m.tenant_id, m]))
                for (const om of otherMembers) {
                  const mine = myByTenant.get(om.tenant_id)
                  if (!mine) {
                    await tx
                      .update(TenantMemberTable)
                      .set({ user_id: input.userID, email: om.email ?? other?.email, updated_at: input.now })
                      .where(
                        and(
                          eq(TenantMemberTable.tenant_id, om.tenant_id),
                          eq(TenantMemberTable.user_id, existingOwner),
                        ),
                      )
                  } else if (roleRank(om.role) > roleRank(mine.role)) {
                    await tx
                      .update(TenantMemberTable)
                      .set({ role: om.role, updated_at: input.now })
                      .where(
                        and(eq(TenantMemberTable.tenant_id, om.tenant_id), eq(TenantMemberTable.user_id, input.userID)),
                      )
                  }
                }
                await tx
                  .update(AgentApiTokenTable)
                  .set({ user_id: input.userID })
                  .where(eq(AgentApiTokenTable.user_id, existingOwner))
                await tx
                  .update(TenantInviteTable)
                  .set({ invited_by: input.userID })
                  .where(eq(TenantInviteTable.invited_by, existingOwner))
                await tx
                  .update(TenantInviteLinkTable)
                  .set({ created_by: input.userID })
                  .where(eq(TenantInviteLinkTable.created_by, existingOwner))
                await tx
                  .update(TenantGitHubInstallationTable)
                  .set({ added_by: input.userID })
                  .where(eq(TenantGitHubInstallationTable.added_by, existingOwner))
                await tx
                  .update(TenantBraidSourceTable)
                  .set({ added_by: input.userID })
                  .where(eq(TenantBraidSourceTable.added_by, existingOwner))
                await tx
                  .update(TenantBlockTable)
                  .set({ blocked_by: input.userID })
                  .where(eq(TenantBlockTable.blocked_by, existingOwner))
                const otherBlocks = await tx
                  .select()
                  .from(TenantBlockTable)
                  .where(eq(TenantBlockTable.user_id, existingOwner))
                if (otherBlocks.length > 0) {
                  await tx
                    .insert(TenantBlockTable)
                    .values(
                      otherBlocks.map((b) => ({
                        tenant_id: b.tenant_id,
                        user_id: input.userID,
                        blocked_by: b.blocked_by,
                        created_at: b.created_at,
                      })),
                    )
                    .onConflictDoNothing()
                }
                await tx
                  .update(UserEmailTable)
                  .set({ user_id: input.userID, is_primary: false, updated_at: input.now })
                  .where(eq(UserEmailTable.user_id, existingOwner))
                await tx.delete(UserTable).where(eq(UserTable.id, existingOwner))
              }

              const cleanName = input.displayName?.trim() || null
              const emailPatch: EmailUpdatePatch = {
                user_id: input.userID,
                verified_at: input.now,
                updated_at: input.now,
              }
              if (cleanName !== null) emailPatch.display_name = cleanName
              const upserted = (
                await tx
                  .insert(UserEmailTable)
                  .values({
                    email: normalized,
                    user_id: input.userID,
                    is_primary: false,
                    display_name: cleanName,
                    verified_at: input.now,
                    created_at: input.now,
                    updated_at: input.now,
                  })
                  .onConflictDoUpdate({
                    target: UserEmailTable.email,
                    set: emailPatch,
                  })
                  .returning()
              )[0]

              let finalRow = upserted
              const currentUser = (await tx.select().from(UserTable).where(eq(UserTable.id, input.userID)).limit(1))[0]
              if (currentUser && currentUser.email.endsWith("@guest.bwf.local")) {
                await tx
                  .delete(UserEmailTable)
                  .where(and(eq(UserEmailTable.user_id, input.userID), eq(UserEmailTable.email, currentUser.email)))
                const promoted = (
                  await tx
                    .update(UserEmailTable)
                    .set({ is_primary: true, updated_at: input.now })
                    .where(and(eq(UserEmailTable.user_id, input.userID), eq(UserEmailTable.email, normalized)))
                    .returning()
                )[0]
                await tx
                  .update(UserTable)
                  .set({ email: normalized, updated_at: input.now })
                  .where(eq(UserTable.id, input.userID))
                if (promoted) finalRow = promoted
              }

              return { ok: true as const, linked: toLinkedEmail(finalRow), mergedUserID }
            }),
          )
          if (!outcome.ok) {
            return yield* Effect.fail(new BwfError.InvalidRequestError({ message: outcome.message }))
          }
          return { linked: outcome.linked, mergedUserID: outcome.mergedUserID }
        }),

      updateUserEmail: (input) =>
        Effect.gen(function* () {
          const normalized = input.email.trim().toLowerCase()
          const updated = yield* Effect.promise(async () =>
            db.transaction(async (tx) => {
              await tx.select().from(UserTable).where(eq(UserTable.id, input.userID)).for("update").limit(1)
              const current = (
                await tx
                  .select()
                  .from(UserEmailTable)
                  .where(and(eq(UserEmailTable.email, normalized), eq(UserEmailTable.user_id, input.userID)))
                  .limit(1)
              )[0]
              if (!current) return undefined

              if (input.isPrimary === true && !current.is_primary) {
                await tx
                  .update(UserEmailTable)
                  .set({ is_primary: false, updated_at: input.now })
                  .where(eq(UserEmailTable.user_id, input.userID))
                await tx
                  .update(UserTable)
                  .set({ email: normalized, updated_at: input.now })
                  .where(eq(UserTable.id, input.userID))
              }

              const nextDisplayName =
                input.displayName === undefined
                  ? current.display_name
                  : input.displayName === null || input.displayName.trim().length === 0
                    ? null
                    : input.displayName.trim()

              const rows = await tx
                .update(UserEmailTable)
                .set({
                  is_primary: input.isPrimary === true ? true : current.is_primary,
                  display_name: nextDisplayName,
                  updated_at: input.now,
                })
                .where(and(eq(UserEmailTable.email, normalized), eq(UserEmailTable.user_id, input.userID)))
                .returning()
              return rows[0] ? toLinkedEmail(rows[0]) : undefined
            }),
          )
          if (!updated) {
            return yield* Effect.fail(
              new BwfError.NotFoundError({
                resource: "user_email",
                id: normalized,
                message: "Linked email not found.",
              }),
            )
          }
          return updated
        }),

      unlinkUserEmail: (userID, email) =>
        Effect.gen(function* () {
          const normalized = email.trim().toLowerCase()
          const outcome = yield* Effect.promise(() =>
            db.transaction(async (tx) => {
              await tx.select().from(UserTable).where(eq(UserTable.id, userID)).for("update").limit(1)
              const current = (
                await tx
                  .select()
                  .from(UserEmailTable)
                  .where(and(eq(UserEmailTable.email, normalized), eq(UserEmailTable.user_id, userID)))
                  .limit(1)
              )[0]
              if (!current) return { status: "missing" as const }
              if (current.is_primary) return { status: "primary" as const }
              const removed = await tx
                .delete(UserEmailTable)
                .where(
                  and(
                    eq(UserEmailTable.email, normalized),
                    eq(UserEmailTable.user_id, userID),
                    eq(UserEmailTable.is_primary, false),
                  ),
                )
                .returning({ email: UserEmailTable.email })
              await tx
                .update(TenantMemberTable)
                .set({ email: null })
                .where(and(eq(TenantMemberTable.user_id, userID), eq(TenantMemberTable.email, normalized)))
              return { status: "ok" as const, removed: removed.length > 0 }
            }),
          )
          if (outcome.status === "primary") {
            return yield* Effect.fail(
              new BwfError.InvalidRequestError({
                message: "Cannot unlink primary email. Set another linked email as primary first.",
              }),
            )
          }
          return outcome.status === "ok" && outcome.removed
        }),
    }),
  )

const memberName = sql<string>`coalesce(${TenantMemberTable.name}, ${UserTable.name})`
const memberEmail = sql<string>`coalesce(${TenantMemberTable.email}, ${UserTable.email})`

function toUser(row: typeof UserTable.$inferSelect) {
  return new User.Info({
    id: row.id,
    email: row.email,
    name: row.name,
    avatarURL: row.avatar_url ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function toLook(row: { about: string | null; picture: Profile.Picture | null; hue: number | null }) {
  return { about: row.about ?? undefined, picture: row.picture ?? undefined, hue: row.hue ?? undefined }
}

function toMember(member: typeof TenantMemberTable.$inferSelect, user: typeof UserTable.$inferSelect) {
  const picture = member.picture ?? user.picture
  return new Tenant.Member({
    tenantID: member.tenant_id,
    userID: member.user_id,
    role: member.role,
    name: member.name ?? user.name,
    avatarURL: user.avatar_url ?? undefined,
    about: member.about ?? user.about ?? undefined,
    picture: picture === null || picture === "letter" ? undefined : picture,
    hue: member.hue ?? user.hue ?? undefined,
    createdAt: member.created_at,
    updatedAt: member.updated_at,
  })
}

function toInviteLink(row: typeof TenantInviteLinkTable.$inferSelect, createdByName: string) {
  return new InviteLink.Info({
    code: row.code,
    tenantID: row.tenant_id,
    channelID: row.channel_id ?? undefined,
    role: row.role,
    createdBy: row.created_by,
    createdByName,
    expiresAt: row.expires_at ?? undefined,
    maxUses: row.max_uses ?? undefined,
    uses: row.uses,
    cancelledAt: row.cancelled_at ?? undefined,
    createdAt: row.created_at,
  })
}

function toInstallation(row: typeof TenantGitHubInstallationTable.$inferSelect) {
  return new GitHub.Installation({
    id: row.installation_id,
    account: row.account,
    accountType: row.account_type,
    createdAt: row.created_at,
    allRepositories: row.all_repositories,
    repositories: row.repositories,
  })
}

function toBraidSource(row: typeof TenantBraidSourceTable.$inferSelect): ControlPlaneStore.BraidSourceRecord {
  return {
    tenantID: row.tenant_id,
    url: row.url,
    apiKey: row.api_key,
    gateUrl: row.gate_url ?? undefined,
    gateKey: row.gate_key ?? undefined,
    gateRepo: row.gate_repo ?? undefined,
    addedBy: row.added_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toChannelInfo(row: typeof ChannelTable.$inferSelect) {
  return new Channel.Info({
    id: row.id,
    tenantID: row.tenant_id,
    slug: row.slug,
    name: row.name,
    kind: row.kind,
    openCodeSessionID: row.opencode_session_id ?? undefined,
    repo: row.repo ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function toProjectInfo(row: typeof ProjectTable.$inferSelect) {
  return new Project.Info({
    id: row.id,
    tenantID: row.tenant_id,
    slug: row.slug,
    name: row.name,
    status: row.status ?? "in_progress",
    summary: row.summary ?? undefined,
    icon: row.icon ?? undefined,
    instructions: row.instructions ?? undefined,
    repo: row.repo ?? undefined,
    coordinatorSessionID: row.coordinator_session_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function parseScopes(raw: string): Array<string> {
  return Option.match(decodeScopes(raw), {
    onNone: () => [],
    onSome: (scopes) => [...scopes],
  })
}

function toAgentApiTokenRecord(row: typeof AgentApiTokenTable.$inferSelect): ControlPlaneStore.AgentApiTokenRecord {
  return {
    id: row.id,
    userID: row.user_id,
    tenantID: row.tenant_id ?? null,
    name: row.name,
    tokenPrefix: row.token_prefix,
    tokenHash: row.token_hash,
    scopes: parseScopes(row.scopes),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    expiresAt: row.expires_at ?? null,
    revokedAt: row.revoked_at ?? null,
  }
}

function toLinkedEmail(row: typeof UserEmailTable.$inferSelect): User.LinkedEmail {
  return new User.LinkedEmail({
    email: row.email,
    isPrimary: row.is_primary,
    displayName: row.display_name ?? undefined,
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}
