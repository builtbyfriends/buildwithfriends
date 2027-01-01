import { describe, expect, test } from "bun:test"
import { Channel } from "@bwf/schema/channel"
import { GitHub } from "@bwf/schema/github"
import { InviteLink } from "@bwf/schema/invite-link"
import { Slug } from "@bwf/schema/schema"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { drizzle } from "drizzle-orm/node-postgres"
import { Effect } from "effect"
import { Client } from "pg"
import { PostgresControlPlaneStore } from "../src/control-plane/postgres.js"
import { ControlPlaneStore } from "../src/control-plane/repository.js"
import {
  TenantBlockTable,
  TenantGitHubInstallationTable,
  TenantInviteLinkTable,
  TenantBraidSourceTable,
  TenantMemberTable,
  UserEmailTable,
} from "../src/db/schema.js"

const DATABASE_URL = process.env.DATABASE_URL

describe.skipIf(!DATABASE_URL)("PostgresControlPlaneStore integration", () => {
  const withDb = async <A>(
    fn: (client: Client, db: PostgresControlPlaneStore.PostgresDb, store: ControlPlaneStore.Interface) => Promise<A>,
  ) => {
    const client = new Client({ connectionString: DATABASE_URL })
    await client.connect()
    try {
      const db = drizzle({ client })
      const store = Effect.runSync(
        Effect.provide(
          Effect.gen(function* () {
            return yield* ControlPlaneStore.Service
          }),
          PostgresControlPlaneStore.layer(db),
        ),
      )
      return await fn(client, db, store)
    } finally {
      await client.end()
    }
  }

  test("upsertUser survives primary email change with stale JWT email, and user_email enforces single primary", async () => {
    await withDb(async (_client, db, store) => {
      const now = Date.now()
      const suffix = crypto.randomUUID().slice(0, 8)
      const oldEmail = `old-${suffix}@example.com`
      const newEmail = `new-${suffix}@example.com`
      const userID = User.ID.create()

      await Effect.runPromise(store.upsertUser({ id: userID, email: oldEmail, name: "Alice", now }))
      await Effect.runPromise(
        store.createEmailLinkCode({
          id: `cod_${suffix}`,
          userID,
          email: newEmail,
          codeHash: "hash123",
          expiresAt: now + 60_000,
          now,
        }),
      )
      await Effect.runPromise(store.verifyAndLinkUserEmail({ userID, email: newEmail, codeHash: "hash123", now }))
      await Effect.runPromise(store.updateUserEmail({ userID, email: newEmail, isPrimary: true, now: now + 1 }))

      // Stale JWT still carries oldEmail — upsertUser must update by userID without 23505.
      const updated = await Effect.runPromise(
        store.upsertUser({
          id: userID,
          email: oldEmail,
          name: "Alice",
          avatarURL: "https://example.com/a.png",
          now: now + 2,
        }),
      )
      expect(updated.id).toBe(userID)
      expect(updated.email).toBe(newEmail)

      // Partial unique index must reject a second is_primary = true row for the same user.
      await expect(
        db.insert(UserEmailTable).values({
          email: `dup-${suffix}@example.com`,
          user_id: userID,
          is_primary: true,
          verified_at: now,
          created_at: now,
          updated_at: now,
        }),
      ).rejects.toThrow()
    })
  })

  test("account merge preserves tenant_block, github installations, and braid source", async () => {
    await withDb(async (_client, db, store) => {
      const now = Date.now()
      const suffix = crypto.randomUUID().slice(0, 8)
      const keepID = User.ID.create()
      const mergeID = User.ID.create()
      const tenantID = Tenant.ID.create()
      const channelID = Channel.ID.create()

      await Effect.runPromise(store.upsertUser({ id: keepID, email: `keep-${suffix}@example.com`, name: "Keep", now }))
      await Effect.runPromise(
        store.upsertUser({ id: mergeID, email: `merge-${suffix}@example.com`, name: "Merge", now }),
      )
      await Effect.runPromise(
        store.createTenantWithOwner({
          id: tenantID,
          slug: Slug.make(`t-${suffix}`),
          name: "Test Space",
          ownerID: keepID,
          defaultChannels: [{ id: channelID, slug: Slug.make("general"), name: "general", kind: "text" }],
          now,
        }),
      )
      await db.insert(TenantBlockTable).values({
        tenant_id: tenantID,
        user_id: mergeID,
        blocked_by: keepID,
        created_at: now,
      })
      await db.insert(TenantGitHubInstallationTable).values({
        tenant_id: tenantID,
        installation_id: GitHub.InstallationID.make(Math.floor(Math.random() * 1_000_000) + 1),
        account: `org-${suffix}`,
        account_type: "Organization",
        added_by: mergeID,
        created_at: now,
      })
      await db.insert(TenantBraidSourceTable).values({
        tenant_id: tenantID,
        url: "https://braid.example.com",
        api_key: "key",
        added_by: mergeID,
        created_at: now,
        updated_at: now,
      })

      await Effect.runPromise(
        store.createEmailLinkCode({
          id: `codm_${suffix}`,
          userID: keepID,
          email: `merge-${suffix}@example.com`,
          codeHash: "mergehash",
          expiresAt: now + 60_000,
          now,
        }),
      )
      const merged = await Effect.runPromise(
        store.verifyAndLinkUserEmail({
          userID: keepID,
          email: `merge-${suffix}@example.com`,
          codeHash: "mergehash",
          now,
        }),
      )
      expect(merged.mergedUserID).toBe(mergeID)

      // All records must survive under keepID.
      const blocks = await Effect.runPromise(store.listBlocks(tenantID))
      expect(blocks.some((b) => b.userID === keepID)).toBe(true)
      const installs = await Effect.runPromise(store.listGitHubInstallations(tenantID))
      expect(installs).toHaveLength(1)
      const braid = await Effect.runPromise(store.getBraidSource(tenantID))
      expect(braid?.addedBy).toBe(keepID)
    })
  })

  test("CHECK constraints and composite tenant FKs reject invalid rows", async () => {
    await withDb(async (_client, db, store) => {
      const now = Date.now()
      const suffix = crypto.randomUUID().slice(0, 8)
      const ownerID = User.ID.create()
      const tenantA = Tenant.ID.create()
      const tenantB = Tenant.ID.create()
      const chanB = Channel.ID.create()

      await Effect.runPromise(store.upsertUser({ id: ownerID, email: `chk-${suffix}@example.com`, name: "Chk", now }))
      await Effect.runPromise(
        store.createTenantWithOwner({
          id: tenantA,
          slug: Slug.make(`ta-${suffix}`),
          name: "A",
          ownerID,
          defaultChannels: [],
          now,
        }),
      )
      await Effect.runPromise(
        store.createTenantWithOwner({
          id: tenantB,
          slug: Slug.make(`tb-${suffix}`),
          name: "B",
          ownerID,
          defaultChannels: [{ id: chanB, slug: Slug.make("b-chan"), name: "b", kind: "text" }],
          now,
        }),
      )

      // Cross-tenant landing_channel_id must be rejected by composite FK.
      await expect(
        db
          .insert(TenantMemberTable)
          .values({
            tenant_id: tenantA,
            user_id: ownerID,
            role: "member",
            landing_channel_id: chanB,
            created_at: now,
            updated_at: now,
          })
          .onConflictDoUpdate({
            target: [TenantMemberTable.tenant_id, TenantMemberTable.user_id],
            set: { landing_channel_id: chanB },
          }),
      ).rejects.toThrow()

      // uses > max_uses must be rejected by tenant_invite_link_uses_chk.
      await expect(
        db.insert(TenantInviteLinkTable).values({
          code: InviteLink.Code.create(),
          tenant_id: tenantA,
          role: "member",
          created_by: ownerID,
          max_uses: 1,
          uses: 2,
          created_at: now,
        }),
      ).rejects.toThrow()
    })
  })
})
